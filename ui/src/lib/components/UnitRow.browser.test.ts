import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import UnitRow from "./UnitRow.svelte";
import { projectIcons } from "#lib/projectIcons.svelte.js";
import type { GitState, HoldReason, PlanGate, Session, SessionActivity } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
import type { ReviewVerdict } from "#lib/types.js";
import { overwriteGetLocale } from "#lib/paraglide/runtime.js";
import { clearDecommissioning, markDecommissioning } from "#lib/decommissioning.svelte.js";

// Mock api so the reviews store's load() never fires real network calls, and so the
// hold-row CTA's three fail-closed calls (releasePlanGate/reviewPlan/resumeQuota) are
// under test control instead of hitting the network.
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getReviews: vi.fn(async () => ({})),
    getReviewingIds: vi.fn(async () => []),
    releasePlanGate: vi.fn(async () => true),
    reviewPlan: vi.fn(async (): Promise<import("#lib/api.js").PlanReviewTrigger> => "started"),
    resumeQuota: vi.fn(async () => ({ status: "resumed" as const })),
    retryCi: vi.fn(
      async () => ({ ok: true }) as { ok: boolean; reason?: "unsupported" | "no-run" },
    ),
    mergePr: vi.fn(async () => ({ state: "merged" }) as never),
    setReadyToMerge: vi.fn(async () => {}),
    updateEpic: vi.fn(async () => ({}) as never),
    interruptSession: vi.fn(async () => {}),
    resolveGhPermissionRequest: vi.fn(async () => {}),
  };
});

const { reviews, planGates, repoConfig, agentReports } = await import("#lib/reviews.svelte.js");
const {
  releasePlanGate,
  reviewPlan,
  resumeQuota,
  retryCi,
  mergePr,
  interruptSession,
  updateEpic,
  setReadyToMerge,
  resolveGhPermissionRequest,
} = await import("#lib/api.js");
const { toasts } = await import("#lib/toasts.svelte.js");
const { buildQueues } = await import("#lib/buildQueues.svelte.js");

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

const baseVerdict: ReviewVerdict = {
  sessionId: "s1",
  headSha: "abc",
  decision: "commented",
  summary: "",
  body: "## findings",
  findings: [],
  addressRound: 0,
  addressCap: 5,
  finalRoundPending: false,
  finalRoundTimeoutMs: 900_000,
  updatedAt: Date.now(),
};

const baseGate: PlanGate = {
  sessionId: "s1",
  planHash: "h",
  decision: "changes_requested",
  summary: "tighten scope",
  body: "",
  findings: ["tighten scope"],
  round: 3,
  cap: 3,
  approved: false,
  plan: "# Plan",
  blocks: [],
  updatedAt: Date.now(),
};

const openGreenGit = (over: Partial<GitState> = {}): GitState => ({
  kind: "github",
  state: "open",
  checks: "success",
  number: 7,
  deployConfigured: false,
  ...over,
});

beforeEach(() => {
  reviews.reviewing = {};
  reviews.map = {};
  planGates.reviewing = {};
  planGates.map = {};
  repoConfig.previewOpenMode = {};
  repoConfig.loaded = {};
  repoConfig.settled = {};
  toasts.items = [];
  vi.mocked(releasePlanGate).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(reviewPlan).mockReset().mockResolvedValue("started");
  vi.mocked(resumeQuota).mockReset().mockResolvedValue({ status: "resumed" });
  vi.mocked(retryCi).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(mergePr)
    .mockReset()
    .mockResolvedValue({ state: "merged" } as never);
  vi.mocked(interruptSession).mockReset().mockResolvedValue(undefined);
});

function loadPreviewMode(repoPath: string, mode: "ask" | "inline" | "tab" = "ask") {
  repoConfig.previewOpenMode = { ...repoConfig.previewOpenMode, [repoPath]: mode };
  repoConfig.loaded = { ...repoConfig.loaded, [repoPath]: true };
  repoConfig.settled = { ...repoConfig.settled, [repoPath]: true };
}

describe("UnitRow desktop badge layout", () => {
  let host: HTMLDivElement;
  let viewport: { width: number; height: number };

  beforeEach(async () => {
    viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 900);
    host = document.createElement("div");
    host.className = "units";
    host.style.container = "herd / inline-size";
    document.body.appendChild(host);
  });

  afterEach(async () => {
    host.remove();
    overwriteGetLocale(() => "en");
    await page.viewport(viewport.width, viewport.height);
  });

  async function mountRow(width: number, loaded = false, preview = false) {
    host.style.width = `${width}px`;
    const id = "badge-layout";
    if (loaded) reviews.map = { [id]: { ...baseVerdict, sessionId: id } };
    const onselect = vi.fn();
    loadPreviewMode("/repo/a", "inline");
    render(UnitRow, {
      target: host,
      props: {
        session: session({
          id,
          agentProvider: "codex",
          issueNumber: 72,
          issueUrl: "https://example.test/issues/72",
          planPhase: "planning",
        }),
        selected: false,
        nowMs: 3 * 86_400_000,
        onselect,
        git: loaded ? openGreenGit() : undefined,
        previewPort: preview ? 5174 : null,
      },
    });
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const badges = [...host.querySelectorAll<HTMLElement>(".u-badges > *")].filter(
      (el) => el.getBoundingClientRect().width > 0,
    );
    // PREVIEW rides in the strip as its first segment.
    expect(badges).toHaveLength((loaded ? 5 : 3) + (preview ? 1 : 0));
    return { badges, onselect };
  }

  const centerY = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return rect.top + rect.height / 2;
  };

  for (const locale of ["en", "de"] as const) {
    it(`keeps three short badges on one desktop row [${locale}]`, async () => {
      overwriteGetLocale(() => locale);
      const { badges } = await mountRow(360);
      for (const badge of badges.slice(1)) {
        expect(Math.abs(centerY(badge) - centerY(badges[0]))).toBeLessThanOrEqual(1);
      }
    });

    it.each([244, 300])(`wraps a loaded desktop row at %ipx [${locale}]`, async (width) => {
      overwriteGetLocale(() => locale);
      const { badges } = await mountRow(width, true, true);
      expect(Math.abs(centerY(badges[1]) - centerY(badges[0]))).toBeLessThanOrEqual(1);
      expect(centerY(badges.at(-1)!)).toBeGreaterThan(centerY(badges[0]) + 1);
      const unit = host.querySelector<HTMLElement>(".unit")!;
      const bounds = unit.getBoundingClientRect();
      expect(unit.scrollWidth).toBeLessThanOrEqual(unit.clientWidth + 1);
      for (const badge of [...badges, host.querySelector<HTMLElement>(".preview-badge")!]) {
        const rect = badge.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
        expect(rect.right).toBeLessThanOrEqual(bounds.right);
        await expect.element(badge).toBeVisible();
      }
      const clock = host.querySelector<HTMLElement>(".elapsed")!.getBoundingClientRect();
      expect(clock.bottom).toBeLessThanOrEqual(badges[0].getBoundingClientRect().top);
      const meta = host.querySelector<HTMLElement>(".meta")!.getBoundingClientRect();
      expect(meta.top).toBeGreaterThanOrEqual(badges.at(-1)!.getBoundingClientRect().bottom);
    });
  }

  it.each([361, 380])("lays the badges out as one strip on desktop at %ipx", async (width) => {
    const { badges } = await mountRow(width);
    for (const badge of badges.slice(1)) {
      expect(Math.abs(centerY(badge) - centerY(badges[0]))).toBeLessThanOrEqual(1);
    }
    const clock = host.querySelector<HTMLElement>(".elapsed")!.getBoundingClientRect();
    expect(clock.bottom).toBeLessThanOrEqual(badges[0].getBoundingClientRect().top);
    const meta = host.querySelector<HTMLElement>(".meta")!.getBoundingClientRect();
    expect(meta.top).toBeGreaterThanOrEqual(badges.at(-1)!.getBoundingClientRect().bottom);
  });

  it.each([320, 390])("keeps the phone list's rail beside the content at %ipx", async (width) => {
    host.classList.add("flow");
    const { badges } = await mountRow(width);
    for (let i = 1; i < badges.length; i++) {
      expect(badges[i].getBoundingClientRect().top).toBeGreaterThanOrEqual(
        badges[i - 1].getBoundingClientRect().bottom,
      );
    }
    const name = host.querySelector<HTMLElement>(".u-top")!.getBoundingClientRect();
    expect(badges[0].getBoundingClientRect().left).toBeGreaterThan(name.left);
    expect(badges[0].getBoundingClientRect().top).toBeLessThan(name.bottom);
  });

  it("clips the divider of the segment that starts a wrapped line", async () => {
    const { badges } = await mountRow(244, true, true);
    const strip = host.querySelector<HTMLElement>(".u-badges")!.getBoundingClientRect();
    const right = host.querySelector<HTMLElement>(".u-right")!.getBoundingClientRect();
    // the strip reaches left past its row by exactly one divider + gutter …
    expect(strip.left).toBeLessThan(right.left);
    // … so every line-leading segment's border sits outside the visible row
    const lineStarts = badges.filter((b, i) => i === 0 || centerY(b) > centerY(badges[i - 1]) + 1);
    expect(lineStarts.length).toBeGreaterThan(1);
    for (const b of lineStarts) {
      expect(b.getBoundingClientRect().left).toBeLessThan(right.left);
    }
  });

  it("says the build queue once: the strip drops it while the activity line shows the step", async () => {
    const id = "queue-dedup";
    const steps = [
      { id: "1", title: "first", status: "done" as const, position: 0 },
      { id: "2", title: "second", status: "active" as const, position: 1 },
    ];
    buildQueues.map = { [id]: { sessionId: id, approved: true, steps } };
    const props = { selected: false, nowMs: 60_000, onselect: vi.fn() };
    const { rerender } = await render(UnitRow, {
      target: host,
      props: { ...props, session: session({ id, status: "running" }) },
    });
    await expect.element(page.getByText(m.pulse_step_of({ index: 2, total: 2 }))).toBeVisible();
    expect(host.querySelector(".queue-badge")).toBeNull();
    // idle: no live step on the activity line → the queue segment is back
    await rerender({ ...props, session: session({ id, status: "idle" }) });
    await expect.element(page.getByText("1/2")).toBeVisible();
    buildQueues.map = {};
  });

  it.each([
    { flow: false, position: "absolute" },
    { flow: true, position: "relative" },
  ])(
    "parks the decommission ✕ out of the strip's flow, above the row overlay (%j)",
    async ({ flow, position }) => {
      host.classList.toggle("flow", flow);
      host.style.width = "380px";
      await render(UnitRow, {
        target: host,
        props: {
          session: session({ id: "decom" }),
          selected: false,
          nowMs: 60_000,
          onselect: vi.fn(),
          ondecommission: vi.fn(),
        },
      });
      const decom = host.querySelector<HTMLElement>(".row-decom")!;
      const style = getComputedStyle(decom);
      // desktop: out of flow, so no blank line above the strip; phone: in the rail but still
      // raised — either way z-index 1 keeps it clickable over .unit-hit
      expect(style.position).toBe(position);
      expect(style.zIndex).toBe("1");
    },
  );

  it("keeps the compact issue link reachable above the row overlay", async () => {
    const { onselect } = await mountRow(360);
    const link = host.querySelector<HTMLAnchorElement>("a.issue-badge")!;
    // Observe the real pointer click, but keep the test from opening an external tab.
    const clicked = vi.fn((event: MouseEvent) => event.preventDefault());
    link.addEventListener("click", clicked);
    await page.getByRole("link", { name: m.issuebadge_open_label({ number: 72 }) }).click();
    expect(clicked).toHaveBeenCalledOnce();
    expect(link.href).toBe("https://example.test/issues/72");
    expect(onselect).not.toHaveBeenCalled();
  });

  // The REPORT chip is a de-boxed segment like its siblings: a strip divider on desktop, bare
  // text on the phone rail — never a partial box whose border clips the count.
  it.each([false, true])("de-boxes the REPORT chip in the badge strip (flow=%s)", async (flow) => {
    if (flow) host.classList.add("flow");
    host.style.width = "390px";
    const id = "report-chip";
    agentReports.apply(id, [{ id: "r1", category: "other", message: "x", detail: null, ts: 0 }]);
    try {
      render(UnitRow, {
        target: host,
        props: { session: session({ id }), selected: false, nowMs: 0, onselect: vi.fn() },
      });
      const chip = await vi.waitFor(() =>
        host.querySelector<HTMLElement>(".u-badges > .arb-chip")!,
      );
      const s = getComputedStyle(chip);
      expect([s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth]).toEqual([
        "0px",
        "0px",
        "0px",
      ]);
      expect(s.borderLeftWidth).toBe(flow ? "0px" : "1px");
      expect(s.paddingRight).toBe(flow ? "0px" : "9px");
      expect(chip.scrollWidth).toBeLessThanOrEqual(chip.offsetWidth);
    } finally {
      agentReports.drop(id);
    }
  });
});

describe("UnitRow runtime environment", () => {
  it.each([
    { showModel: true, runtimeEffort: "high" },
    { showModel: false, runtimeEffort: "high" },
    { showModel: false, runtimeEffort: null },
  ])(
    "keeps the model tooltip off the task ID and its action menu (%j)",
    async ({ showModel, runtimeEffort }) => {
      const onselect = vi.fn();
      render(UnitRow, {
        session: session({
          id: "task-id-hover",
          runtimeModel: "gpt-6-astra",
          runtimeEffort,
        }),
        selected: false,
        nowMs: Date.now(),
        showModel,
        onselect,
      });

      const taskId = page.getByRole("button", {
        name: m.taskid_button_title({ desig: "TASK-01" }),
      });
      await taskId.hover();
      // Poll, not a snapshot: a pointer left over from an earlier test file can sit where the
      // adjacent environment chip renders, so Chromium opens that chip's tip on layout and the
      // move onto the task ID only closes it after statusTip's 140ms grace. A tip the task ID
      // itself opened would stay open while hovered and still fail this.
      await expect.poll(() => document.querySelector(".status-tip:popover-open")).toBeNull();
      await taskId.click();
      await expect.element(page.getByRole("menuitem", { name: m.taskid_copy() })).toBeVisible();
      expect(document.querySelector(".status-tip:popover-open")).toBeNull();
      expect(onselect).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      await expect.element(taskId).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("menuitem", { name: m.taskid_copy() })).toBeVisible();
      expect(document.querySelector(".status-tip:popover-open")).toBeNull();
    },
  );

  it("shows the concrete Codex runtime model and effort", () => {
    render(UnitRow, {
      session: session({ id: "codex-runtime", agentProvider: "codex" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      activity: {
        lastActivityTs: Date.now(),
        summary: null,
        recentTs: [],
        recentErrTs: [],
        runtimeModel: "gpt-6-astra",
        runtimeEffort: "high",
      },
    });

    expect(document.querySelector(".meta-text")?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      `TASK-01 · GPT-6 Astra · ${m.effort_label_high()}`,
    );
  });

  it("shows the concrete Claude model and falls back to the configured effort", () => {
    render(UnitRow, {
      session: session({ id: "claude-runtime", model: "opus", effort: "high" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      activity: {
        lastActivityTs: Date.now(),
        summary: null,
        recentTs: [],
        recentErrTs: [],
        runtimeModel: "claude-opus-5-1",
      },
    });

    expect(document.querySelector(".meta-text")?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      `TASK-01 · Opus 5.1 · ${m.effort_label_high()}`,
    );
  });

  it("uses the configured model and effort before runtime telemetry arrives", () => {
    render(UnitRow, {
      session: session({ id: "configured", model: "opus", effort: "medium" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });

    expect(document.querySelector(".meta-text")?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      `TASK-01 · opus · ${m.effort_label_medium()}`,
    );
  });

  it.each([
    ["max", "Max"],
    ["ultra", "Ultra"],
  ])("shows configured Codex %s before telemetry arrives", (effort, label) => {
    render(UnitRow, {
      session: session({
        id: "codex-clamped-effort",
        agentProvider: "codex",
        model: "gpt-6-astra",
        effort,
      }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });

    expect(document.querySelector(".meta-text")?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      `TASK-01 · gpt-6-astra · ${label}`,
    );
  });
});

describe("UnitRow merging badge", () => {
  it("shows MERGING for a merging session, not READY", async () => {
    const now = Date.now();
    render(UnitRow, {
      session: session({
        id: "a",
        readyToMerge: true,
        mergingSince: now - 1000,
        mergingTrainId: "t",
      }),
      selected: false,
      nowMs: now,
      onselect: () => {},
    });
    await expect.element(page.getByText("MERGING")).toBeInTheDocument();
    await expect.element(page.getByText("READY")).not.toBeInTheDocument();
  });

  it("shows READY for a ready-to-merge session that is not merging", async () => {
    render(UnitRow, {
      session: session({ id: "b", readyToMerge: true }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText("READY")).toBeInTheDocument();
    await expect.element(page.getByText("MERGING")).not.toBeInTheDocument();
  });

  it("shows Changes requested instead of READY for a ready review-blocked session", async () => {
    render(UnitRow, {
      session: session({ id: "c", readyToMerge: true, status: "idle" }),
      git: openGreenGit({
        reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
      }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText("Changes requested by scoop")).toBeInTheDocument();
    await expect.element(page.getByText("READY")).not.toBeInTheDocument();
  });

  it("shows Merge blocked instead of READY after checks clear", async () => {
    render(UnitRow, {
      session: session({ id: "d", readyToMerge: true, status: "idle" }),
      git: openGreenGit({ mergeStateStatus: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText("Merge blocked")).toBeInTheDocument();
    await expect.element(page.getByText("READY")).not.toBeInTheDocument();
  });
});

describe("UnitRow preview badge", () => {
  // The badge text bubbles into the row button's accessible name too, so match the
  // badge precisely by its title attribute rather than the ambiguous role+name.
  it("renders the Preview badge only when a preview port is bound", async () => {
    loadPreviewMode("/repo/a");
    render(UnitRow, {
      session: session({ id: "p1" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8001,
    });
    await expect.element(page.getByTitle("Preview")).toBeInTheDocument();
  });

  it("omits the Preview badge when no preview port is bound", async () => {
    render(UnitRow, {
      session: session({ id: "p2" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: null,
    });
    await expect.element(page.getByTitle("Preview")).not.toBeInTheDocument();
  });

  it("clicking the badge calls onpreview with the session id (not onselect twice)", async () => {
    loadPreviewMode("/repo/a", "inline");
    let previewed: string | null = null;
    let target: "inline" | "tab" | undefined;
    let selects = 0;
    render(UnitRow, {
      session: session({ id: "p3" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => selects++,
      previewPort: 8002,
      onpreview: (id: string, t?: "inline" | "tab") => {
        previewed = id;
        target = t;
      },
    });
    await page.getByTitle("Preview").click();
    expect(previewed).toBe("p3");
    expect(target).toBe("inline");
    // the badge stops propagation, so the row's own select doesn't also fire
    expect(selects).toBe(0);
  });

  it("keeps the badge above the row hit overlay for real pointer targeting", async () => {
    loadPreviewMode("/repo/a", "inline");
    render(UnitRow, {
      session: session({ id: "p3b" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: () => {},
    });
    const badge = page.getByTitle("Preview").element() as HTMLElement;
    const rect = badge.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(hit).toBe(badge);
  });

  it("ask mode opens a chooser and routes each choice", async () => {
    loadPreviewMode("/repo/a", "ask");
    const calls: Array<[string, "inline" | "tab" | undefined]> = [];
    render(UnitRow, {
      session: session({ id: "p4" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: (id: string, target?: "inline" | "tab") => calls.push([id, target]),
    });
    await page.getByTitle("Preview").click();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .toBeInTheDocument();
    expect(document.querySelector(".preview-choice")?.closest(".unit")).toBeNull();
    await page.getByRole("button", { name: "Open inline" }).click();
    expect(calls).toEqual([["p4", "inline"]]);
  });

  it("ask mode closes the chooser when the preview port unbinds", async () => {
    loadPreviewMode("/repo/a", "ask");
    const props = {
      session: session({ id: "p4a" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: () => {},
    };
    const screen = await render(UnitRow, props);
    await page.getByTitle("Preview").click();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .toBeInTheDocument();

    await screen.rerender({ ...props, previewPort: null });

    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .not.toBeInTheDocument();
  });

  it("ask mode keeps the chooser inside the viewport near the bottom edge", async () => {
    loadPreviewMode("/repo/a", "ask");
    render(UnitRow, {
      session: session({ id: "p4b" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: () => {},
    });
    const badge = page.getByTitle("Preview").element();
    const anchor = badge.parentElement as HTMLElement;
    const anchorRect = DOMRect.fromRect({
      x: 120,
      y: window.innerHeight - 12,
      width: 80,
      height: 8,
    });
    const rectSpy = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(anchorRect);

    await page.getByTitle("Preview").click();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .toBeInTheDocument();
    const choice = document.querySelector(".preview-choice") as HTMLElement;
    const top = Number.parseFloat(choice.style.top);
    expect(top).toBeLessThan(anchorRect.top);
    expect(top + choice.getBoundingClientRect().height).toBeLessThanOrEqual(window.innerHeight);
    rectSpy.mockRestore();
  });

  it("ask mode closes the chooser on Escape while focus is inside it", async () => {
    loadPreviewMode("/repo/a", "ask");
    render(UnitRow, {
      session: session({ id: "p4c" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: () => {},
    });
    await page.getByTitle("Preview").click();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .toBeInTheDocument();
    const inline = page.getByRole("button", { name: "Open inline" }).element();
    inline.focus();
    inline.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .not.toBeInTheDocument();
  });

  it("tab mode bypasses the chooser", async () => {
    loadPreviewMode("/repo/a", "tab");
    const calls: Array<[string, "inline" | "tab" | undefined]> = [];
    render(UnitRow, {
      session: session({ id: "p5" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: (id: string, target?: "inline" | "tab") => calls.push([id, target]),
    });
    await page.getByTitle("Preview").click();
    expect(calls).toEqual([["p5", "tab"]]);
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .not.toBeInTheDocument();
  });

  it("does not fall back to ask while repo config is not loaded", async () => {
    const onpreview = vi.fn();
    render(UnitRow, {
      session: session({ id: "p6" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview,
    });
    await page.getByTitle("Loading repo preview setting").click({ force: true });
    expect(onpreview).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .not.toBeInTheDocument();
  });

  it("falls back to ask after repo config loading fails", async () => {
    repoConfig.settled = { "/repo/a": true };
    const calls: Array<[string, "inline" | "tab" | undefined]> = [];
    render(UnitRow, {
      session: session({ id: "p7" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      previewPort: 8002,
      onpreview: (id: string, target?: "inline" | "tab") => calls.push([id, target]),
    });
    await page.getByTitle("Preview").click();
    await expect
      .element(page.getByRole("dialog", { name: "Choose preview target" }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Open inline" }).click();
    expect(calls).toEqual([["p7", "inline"]]);
  });
});

describe("UnitRow context menu", () => {
  function openMenu(rowName: string) {
    const hit = page.getByRole("button", { name: m.unit_open_aria({ name: rowName }) });
    hit
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
  }

  it("offers Rename and calls the row rename handler", async () => {
    const onrename = vi.fn();
    render(UnitRow, {
      session: session({ id: "rename-row", name: "rename row" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onrename,
    });

    openMenu("rename row");

    await page.getByRole("menuitem", { name: m.cardmenu_rename() }).click();

    expect(onrename).toHaveBeenCalledWith("rename-row");
  });

  it("offers Continue with for an open-PR in-flight row", async () => {
    const onreplace = vi.fn();
    render(UnitRow, {
      session: session({ id: "replace-row", name: "replace row", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      git: { state: "open" } as never,
      onreplace,
    });

    openMenu("replace row");

    await page.getByRole("menuitem", { name: m.cardmenu_replace_with() }).click();
    expect(onreplace).toHaveBeenCalledWith("replace-row", { x: 40, y: 40 });
  });

  it("does not offer Continue with for concluded rows", async () => {
    render(UnitRow, {
      session: session({ id: "merged-row", name: "merged row", readyToMerge: true }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      git: { state: "merged" } as never,
      onreplace: vi.fn(),
    });

    openMenu("merged row");

    await expect.element(page.getByText(m.cardmenu_replace_with())).not.toBeInTheDocument();
  });

  // The issue's checks (#3892): every item a row has today, only ordered into blocks — plus "Go to
  // #N" and "Open PR" where the session has an issue and a PR. Wired as the herd wires a local row.
  describe("ordered blocks", () => {
    const wired = () => ({
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      ondecommission: vi.fn(),
      onrename: vi.fn(),
      onamend: vi.fn(),
      onrelaunch: vi.fn(),
      onrelaunchElsewhere: vi.fn(),
      onvariant: vi.fn(),
      onreplace: vi.fn(),
      oncleanTerminal: vi.fn(),
      onaskassistant: vi.fn(),
      onjumpissue: vi.fn(),
    });
    const prGit = () => openGreenGit({ number: 41, url: "https://github.com/o/r/pull/41" });
    const labels = () =>
      Array.from(document.querySelectorAll(".ctx-menu .cm-item .cm-label")).map(
        (l) => l.textContent,
      );

    it("a resting session without PR or issue: the same twelve items, ordered", async () => {
      render(UnitRow, { ...wired(), session: session({ id: "rest", name: "rest row" }) });
      openMenu("rest row");
      await expect.element(page.getByRole("menu")).toBeInTheDocument();
      expect(labels()).toEqual([
        m.operator_assistant_ask(),
        m.cardmenu_resume(),
        m.cardmenu_amend(),
        m.cardmenu_rename(),
        m.cardmenu_shelve(),
        m.cardmenu_relaunch(),
        m.cardmenu_relaunch_elsewhere(),
        m.cardmenu_start_variant(),
        m.cardmenu_replace_with(),
        m.cardmenu_clean_terminal(),
        m.reposettings_menu_open(),
        m.cardmenu_decommission(),
      ]);
      const head = document.querySelector(".cm-head")!;
      expect(head.querySelector(".cm-id")!.textContent).toBe("TASK-01");
      expect(head.querySelector(".cm-kind")!.textContent).toBe(m.ctxmenu_kind_session());
      expect(head.querySelector(".cm-title")!.textContent).toBe("rest row");
    });

    it("a resting session with a mergeable PR and an issue: all of today's items plus Go to and Open PR", async () => {
      render(UnitRow, {
        ...wired(),
        session: session({ id: "pr", name: "pr row", issueNumber: 3829 }),
        git: prGit(),
      });
      openMenu("pr row");
      await expect.element(page.getByRole("menu")).toBeInTheDocument();
      expect(labels()).toEqual([
        m.operator_assistant_ask(),
        m.prbadge_merge(),
        m.prrow_menu_mark_ready(),
        m.cardmenu_resume(),
        m.cardmenu_amend(),
        m.cardmenu_rename(),
        m.cardmenu_shelve(),
        m.cardmenu_relaunch(),
        m.cardmenu_relaunch_elsewhere(),
        m.cardmenu_start_variant(),
        m.cardmenu_replace_with(),
        m.ctxmenu_jump_to({ number: 3829 }),
        m.cardmenu_clean_terminal(),
        m.reposettings_menu_open(),
        m.ctxmenu_open_pr(),
        m.cardmenu_decommission(),
      ]);
      const headings = Array.from(document.querySelectorAll(".ctx-menu .cm-heading")).map(
        (h) => h.textContent,
      );
      expect(headings).toEqual([
        m.ctxmenu_group_pr(),
        m.ctxmenu_group_agent(),
        m.ctxmenu_group_relaunch(),
      ]);
    });

    it("a working session: Stop instead of Resume, and no Mark ready", async () => {
      render(UnitRow, {
        ...wired(),
        session: session({ id: "work", name: "work row", status: "running", issueNumber: 3829 }),
        git: prGit(),
      });
      openMenu("work row");
      await expect.element(page.getByRole("menu")).toBeInTheDocument();
      expect(labels()).toEqual([
        m.operator_assistant_ask(),
        m.prbadge_merge(),
        m.cardmenu_stop(),
        m.cardmenu_amend(),
        m.cardmenu_rename(),
        m.cardmenu_shelve(),
        m.cardmenu_relaunch(),
        m.cardmenu_relaunch_elsewhere(),
        m.cardmenu_start_variant(),
        m.cardmenu_replace_with(),
        m.ctxmenu_jump_to({ number: 3829 }),
        m.cardmenu_clean_terminal(),
        m.reposettings_menu_open(),
        m.ctxmenu_open_pr(),
        m.cardmenu_decommission(),
      ]);
      expect(document.querySelector(".cm-head")!.textContent).toContain(m.ctxmenu_state_working());
    });

    it("Go to #N hands the repo, the issue and its epic to the page", async () => {
      const props = wired();
      render(UnitRow, {
        ...props,
        session: session({ id: "jump", name: "jump row", issueNumber: 12, epicParent: 10 }),
      });
      openMenu("jump row");
      await page.getByRole("menuitem", { name: m.ctxmenu_jump_to({ number: 12 }) }).click();
      expect(props.onjumpissue).toHaveBeenCalledWith("/repo/a", 12, 10);
      expect(document.querySelector(".ctx-menu"), "menu closed").toBeNull();
    });

    it("Open PR opens the session's PR in a new tab", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      try {
        render(UnitRow, {
          ...wired(),
          session: session({ id: "openpr", name: "openpr row" }),
          git: prGit(),
        });
        openMenu("openpr row");
        const item = page.getByRole("menuitem", { name: m.ctxmenu_open_pr() });
        await expect.element(item).toBeInTheDocument();
        expect(item.element().querySelector(".cm-note")!.textContent).toBe("#41");
        await item.click();
        expect(open).toHaveBeenCalledWith(
          "https://github.com/o/r/pull/41",
          "_blank",
          "noopener,noreferrer",
        );
      } finally {
        open.mockRestore();
      }
    });

    it("an unsafe PR URL offers no Open PR", async () => {
      render(UnitRow, {
        ...wired(),
        session: session({ id: "badpr", name: "badpr row" }),
        git: openGreenGit({ number: 41, url: "javascript:alert(1)" }),
      });
      openMenu("badpr row");
      await expect.element(page.getByRole("menu")).toBeInTheDocument();
      expect(page.getByRole("menuitem", { name: m.ctxmenu_open_pr() }).query()).toBeNull();
    });
  });

  describe("Mark ready", () => {
    const readyItem = () => page.getByRole("menuitemcheckbox", { name: m.prrow_menu_mark_ready() });
    const renderReadyRow = (over: Partial<Session>, gitState: string | null = "open") =>
      render(UnitRow, {
        session: session({ id: "ready-row", name: "ready row", ...over }),
        selected: false,
        nowMs: Date.now(),
        onselect: () => {},
        git: gitState ? ({ state: gitState } as never) : undefined,
      });
    beforeEach(() => {
      vi.mocked(setReadyToMerge).mockReset().mockResolvedValue(undefined);
    });

    it("marks an idle row with an open PR ready", async () => {
      renderReadyRow({});
      openMenu("ready row");
      await expect.element(readyItem()).toHaveAttribute("aria-checked", "false");
      await readyItem().click();
      expect(setReadyToMerge).toHaveBeenCalledWith("ready-row", true);
    });

    it("unmarks an already-ready row even without an open PR", async () => {
      renderReadyRow({ readyToMerge: true }, "merged");
      openMenu("ready row");
      await expect.element(readyItem()).toHaveAttribute("aria-checked", "true");
      await readyItem().click();
      expect(setReadyToMerge).toHaveBeenCalledWith("ready-row", false);
    });

    it("is not offered while the agent runs", async () => {
      renderReadyRow({ status: "running" });
      openMenu("ready row");
      await expect.element(page.getByRole("menu")).toBeInTheDocument();
      expect(readyItem().query()).toBeNull();
    });

    it("toasts an alert when the toggle fails", async () => {
      vi.mocked(setReadyToMerge).mockRejectedValue(new Error("ready failed (500)"));
      renderReadyRow({});
      openMenu("ready row");
      await readyItem().click();
      await vi.waitFor(() =>
        expect(
          toasts.items.some((t) => t.text === m.cardmenu_ready_failed({ name: "ready row" })),
        ).toBe(true),
      );
    });
  });

  it("offers Merge PR for a merge-eligible row; merges via the session id after confirming", async () => {
    render(UnitRow, {
      session: session({ id: "merge-row", name: "merge row" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      git: openGreenGit(),
    });

    openMenu("merge row");

    // the menu item only opens the merge confirmation (#2299)
    await page.getByRole("menuitem", { name: m.prbadge_merge() }).click();
    expect(mergePr).not.toHaveBeenCalled();

    const confirm = page.getByRole("button", { name: m.mergeconfirm_confirm(), exact: true });
    await expect.element(confirm).toBeEnabled();
    await confirm.click();

    expect(mergePr).toHaveBeenCalledWith(
      "merge-row",
      expect.objectContaining({ deleteBranch: true }),
    );
    // The toast container isn't mounted in an isolated row render — assert on the store.
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.prbadge_merged_toast({ number: 7 }))).toBe(true),
    );
  });

  it("does not offer Merge PR when the PR is not eligible (draft)", async () => {
    render(UnitRow, {
      session: session({ id: "draft-row", name: "draft row" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      git: openGreenGit({ isDraft: true }),
      onrename: vi.fn(),
    });

    openMenu("draft row");

    await expect.element(page.getByText(m.prbadge_merge())).not.toBeInTheDocument();
  });
});

describe("UnitRow inline repo emoji filter", () => {
  // The emoji's title carries the repo name (hover reveal); match it precisely.
  it("clicking the emoji scopes the filter to this repo (non-additive) without selecting the row", async () => {
    projectIcons.apply({ "/repo/a": "🐑" });
    const onrepofilter = vi.fn();
    let selects = 0;
    render(UnitRow, {
      session: session({ id: "f1" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => selects++,
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    await page.getByTitle("a", { exact: true }).click();
    // the card emoji is always a plain (non-additive) select — Shift multi-select lives on the pills
    expect(onrepofilter).toHaveBeenCalledWith("/repo/a", false);
    expect(selects).toBe(0);
  });

  it("shows the emoji as pressed when this repo is in the active filter", async () => {
    projectIcons.apply({ "/repo/a": "🐑" });
    const onrepofilter = vi.fn();
    render(UnitRow, {
      session: session({ id: "f2" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      repoFilter: new Set(["/repo/a"]),
      onrepofilter,
    });
    const icon = page.getByTitle("a", { exact: true });
    await expect.element(icon).toHaveAttribute("aria-pressed", "true");
    await icon.click();
    // clicking still reports (path, false) — the page's nextRepoFilter clears the sole selection
    expect(onrepofilter).toHaveBeenCalledWith("/repo/a", false);
  });

  it("renders a non-interactive emoji when no onrepofilter is wired", async () => {
    projectIcons.apply({ "/repo/a": "🐑" });
    render(UnitRow, {
      session: session({ id: "f3" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    // the emoji still renders, but as plain decoration — no filter button
    await expect.element(page.getByText("🐑")).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: /repo/i })).not.toBeInTheDocument();
  });
});

describe("UnitRow working-while-blocked (full working treatment)", () => {
  // What the FULL working treatment looks like on a row — asserted identically
  // for a raw-running session and a blocked+flagged one, so the two renders
  // can't drift apart: no pip at all (not the red "!" alarm badge) because the
  // moving activity fuse on the bottom edge carries the running state, the status
  // word in the row's accessible description, and the typing caret.
  async function expectWorkingAffordances(root: HTMLElement) {
    await expect.element(page.getByText(m.status_blocked())).not.toBeInTheDocument();
    const statusWord = m.statuspip_status_aria({ status: m.status_working() });
    expect(root.querySelector("[id^='u-act-']")?.textContent).toContain(statusWord);
    expect(root.querySelector(".pip-col .pip"), "no pip: the edge carries working").toBeNull();
    expect(root.querySelector(".car"), "typing caret present").not.toBeNull();
    expect(root.querySelector(".unit .u-fuse"), "activity fuse on the bottom edge").not.toBeNull();
  }

  it("a blocked session flagged working renders identical to a raw-running one", async () => {
    render(UnitRow, {
      session: session({ id: "wb", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      workingBlocked: { wb: true },
    });
    await expectWorkingAffordances(document.body);
  });

  it("baseline: a raw-running session shows the same affordances", async () => {
    render(UnitRow, {
      session: session({ id: "run", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expectWorkingAffordances(document.body);
  });

  it("a blocked session WITHOUT the flag keeps the blocked treatment", async () => {
    render(UnitRow, {
      session: session({ id: "blk", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      workingBlocked: {},
    });
    // The status slot is empty for a blocked row (no text) — the red "!" alarm
    // StatusPip on the left carries the blocked state instead.
    expect(document.body.querySelector(".pip.badge"), "red ! alarm pip").not.toBeNull();
    expect(document.body.querySelector(".car"), "no typing caret").toBeNull();
  });
});

describe("UnitRow activity fuse", () => {
  const NOW = Date.now();
  const activity = (p: Partial<SessionActivity> = {}): SessionActivity => ({
    lastActivityTs: NOW - 2 * 60_000,
    summary: null,
    recentTs: [],
    recentErrTs: [],
    ...p,
  });

  it("a running row carries the fuse on its bottom edge and no activity line", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "run", status: "running" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
      activity: activity(),
    });
    const fuse = container.querySelector<HTMLElement>(".u-fuse .fuse")!;
    expect(fuse.dataset.tone).toBe("active");
    expect(fuse.getAttribute("aria-hidden")).toBe("true");
    expect(Number(fuse.style.getPropertyValue("--level"))).toBeCloseTo(0.75);
    expect(container.querySelector(".u-activity, .strip, .has-activity")).toBeNull();
    // the recency rides the row's aria-describedby chain as text
    const hit = container.querySelector(".unit-hit")!;
    const ids = hit.getAttribute("aria-describedby")!.split(" ");
    expect(ids).toContain("u-act-run");
    expect(container.querySelector("#u-act-run")?.textContent).toBe(
      m.unitrow_edge_status({
        status: m.statuspip_status_aria({ status: m.status_working() }),
        recency: m.activity_active({ ago: "2m" }),
      }),
    );
    // the moving edge replaces the pip: no dot on a working row
    expect(container.querySelector(".pip-col .pip")).toBeNull();
  });

  it("lies along the row's full bottom edge, 2px tall", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "geo", status: "running" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
      activity: activity(),
    });
    const row = container.querySelector(".unit")!.getBoundingClientRect();
    const fuse = container.querySelector(".u-fuse .fuse")!.getBoundingClientRect();
    expect(fuse.height).toBeCloseTo(2);
    expect(fuse.width).toBeCloseTo(row.width, 0);
    expect(fuse.left).toBeCloseTo(row.left, 0);
    expect(fuse.bottom).toBeCloseTo(row.bottom, 0);
  });

  it("keeps the selected row's bright bottom frame under the fuse track", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "sel", status: "running" }),
      selected: true,
      nowMs: NOW,
      onselect: () => {},
      activity: activity(),
    });
    const fuse = container.querySelector<HTMLElement>(".u-fuse .fuse")!;
    const bright = getComputedStyle(fuse).getPropertyValue("--color-line-bright").trim();
    expect(bright).not.toBe("");
    expect(getComputedStyle(fuse).getPropertyValue("--fuse-track").trim()).toBe(bright);
  });

  it("keeps the pip on rows that are not working", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "blk", status: "blocked" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
    });
    expect(container.querySelector(".pip-col .pip")).not.toBeNull();
    expect(container.querySelector(".u-fuse")).toBeNull();
  });

  it("reads starting, not stalled, before the first activity", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "new", status: "running" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
    });
    expect(container.querySelector<HTMLElement>(".u-fuse .fuse")!.dataset.tone).toBe("starting");
    expect(container.querySelector("#u-act-new")?.textContent).toContain(m.activity_starting());
  });

  it("turns red with a notch when the newest tool call just failed", async () => {
    const failed = NOW - 5_000;
    const { container } = await render(UnitRow, {
      session: session({ id: "err", status: "running" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
      activity: activity({ lastActivityTs: failed, recentTs: [failed], recentErrTs: [failed] }),
    });
    const fill = container.querySelector(".u-fuse .fuse[data-tone='error'] .fill")!;
    expect(getComputedStyle(fill, "::after").height).toBe("7px");
  });

  it("a resting row has no fuse and no recency in its describedby chain", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "idle", status: "idle" }),
      selected: false,
      nowMs: NOW,
      onselect: () => {},
      activity: activity(),
    });
    expect(container.querySelector(".u-fuse")).toBeNull();
    expect(container.querySelector(".unit-hit")!.getAttribute("aria-describedby")).not.toContain(
      "u-act-",
    );
  });
});

describe("UnitRow fine-pointer decommission ✕", () => {
  // vitest browser mode runs a real fine-pointer browser, so coarse.current is
  // false and the hover ✕ (not the swipe reveal) is the affordance under test.
  it("renders the ✕ button only when ondecommission is wired", async () => {
    render(UnitRow, {
      session: session({ id: "d0" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect
      .element(page.getByRole("button", { name: "decommission unit" }))
      .not.toBeInTheDocument();
  });

  it("two-step: first click arms (no fire), second click decommissions — never selects the row", async () => {
    let decommissioned: string | null = null;
    let selects = 0;
    render(UnitRow, {
      session: session({ id: "d1" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => selects++,
      ondecommission: (id: string) => (decommissioned = id),
    });
    const decom = page.getByRole("button", { name: "decommission unit" });
    await expect.element(decom).toBeInTheDocument();
    // the idle ✕ is invisible AND pointer-inert (pointer-events: none) — real CSS
    // applies here, so reveal it the way a user would: hover the row first, which
    // re-enables pointer events via the (hover:hover)+(pointer:fine) reveal rule
    await page.getByRole("button", { name: "Open task one" }).hover();
    await decom.click();
    expect(decommissioned).toBe(null); // armed, not fired
    // arming swaps the label to the confirm state; the second click fires
    await page.getByRole("button", { name: "confirm ✕" }).click();
    expect(decommissioned).toBe("d1");
    // the ✕ sits above the row overlay as a sibling — the row select never fires
    expect(selects).toBe(0);
  });
});

describe("UnitRow committing decommission", () => {
  it("stays dimmed after the undo window while the commit runs, and un-dims when cleared", async () => {
    const { container } = await render(UnitRow, {
      session: session({ id: "dc1" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    const row = () => container.querySelector('[data-unit-id="dc1"]');
    expect(row()?.classList.contains("decommissioning")).toBe(false);
    markDecommissioning("dc1");
    await expect.poll(() => row()?.classList.contains("decommissioning")).toBe(true);
    clearDecommissioning("dc1");
    await expect.poll(() => row()?.classList.contains("decommissioning")).toBe(false);
  });
});

describe("UnitRow coarse-pointer full swipe to decommission", () => {
  // Force `(pointer: coarse)` so the row renders the swipe reveal instead of the hover ✕.
  // UnitRow's MediaQuery is module-level (created at import), but it reads `matches` on
  // every access, so patching the prototype getter is enough for a fresh render.
  // Synthetic pointers aren't "active" to the browser, so setPointerCapture is stubbed.
  beforeEach(() => {
    const desc = Object.getOwnPropertyDescriptor(MediaQueryList.prototype, "matches")!;
    vi.spyOn(MediaQueryList.prototype, "matches", "get").mockImplementation(function (
      this: MediaQueryList,
    ) {
      return this.media === "(pointer: coarse)" || (desc.get!.call(this) as boolean);
    });
    vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockImplementation(() => {});
    vi.spyOn(navigator, "vibrate").mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  function mount(id: string) {
    const ondecommission = vi.fn();
    const onselect = vi.fn();
    render(UnitRow, {
      session: session({ id }),
      selected: false,
      nowMs: Date.now(),
      onselect,
      ondecommission,
    });
    const slider = document.body.querySelector<HTMLElement>(".slider")!;
    const width = document.body.querySelector<HTMLElement>(".swipe-wrap")!.clientWidth;
    return { ondecommission, onselect, slider, width };
  }

  /** Drag left by each of `steps` px (cumulative from the start point), then release. */
  async function drag(slider: HTMLElement, steps: number[], end = "pointerup") {
    const r = slider.getBoundingClientRect();
    const x = r.right - 10;
    const y = r.top + r.height / 2;
    const ev = (type: string, dx: number) =>
      slider.dispatchEvent(
        new PointerEvent(type, { pointerId: 7, clientX: x - dx, clientY: y, bubbles: true }),
      );
    ev("pointerdown", 0);
    for (const dx of steps) {
      ev("pointermove", dx);
      await new Promise((res) => requestAnimationFrame(res));
    }
    ev(end, steps.at(-1) ?? 0);
  }

  it("a full swipe decommissions on release without arming, never selecting the row", async () => {
    const { ondecommission, onselect, slider, width } = mount("fs1");
    expect(width).toBeGreaterThan(0);
    await drag(slider, [20, width * 0.5, width * 0.9]);
    await vi.waitFor(() => expect(ondecommission).toHaveBeenCalledWith("fs1"));
    expect(ondecommission).toHaveBeenCalledTimes(1);
    expect(onselect).not.toHaveBeenCalled();
    expect(navigator.vibrate).toHaveBeenCalledTimes(1);
  });

  it("shows the release label only while past the threshold", async () => {
    const { slider, width } = mount("fs2");
    const r = slider.getBoundingClientRect();
    const ev = (type: string, dx: number) =>
      slider.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 7,
          clientX: r.right - 10 - dx,
          clientY: r.top + 5,
          bubbles: true,
        }),
      );
    ev("pointerdown", 0);
    ev("pointermove", 20);
    ev("pointermove", width * 0.9);
    await expect
      .element(page.getByRole("button", { name: m.viewport_decommission_aria() }))
      .toHaveTextContent(m.unitrow_swipe_release_decommission());
    ev("pointermove", 60);
    await expect
      .element(page.getByRole("button", { name: m.viewport_decommission_aria() }))
      .toHaveTextContent(m.viewport_decommission());
    ev("pointerup", 60);
  });

  it("a partial swipe only reveals the two-step button", async () => {
    const { ondecommission, slider } = mount("fs3");
    await drag(slider, [20, 80]);
    await new Promise((res) => setTimeout(res, 250));
    expect(ondecommission).not.toHaveBeenCalled();
    const decom = page.getByRole("button", { name: m.viewport_decommission_aria() });
    (decom.element() as HTMLElement).click();
    expect(ondecommission).not.toHaveBeenCalled(); // armed
    (decom.element() as HTMLElement).click();
    expect(ondecommission).toHaveBeenCalledWith("fs3");
  });

  it("a pointercancel past the threshold settles the row without decommissioning", async () => {
    const { ondecommission, slider, width } = mount("fs5");
    await drag(slider, [20, width * 0.9], "pointercancel");
    await new Promise((res) => setTimeout(res, 250));
    expect(ondecommission).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("button", { name: m.viewport_decommission_aria() }))
      .toHaveTextContent(m.viewport_decommission());
  });

  it("dragging past the threshold then back under does not decommission", async () => {
    const { ondecommission, slider, width } = mount("fs4");
    await drag(slider, [20, width * 0.9, 80]);
    await new Promise((res) => setTimeout(res, 250));
    expect(ondecommission).not.toHaveBeenCalled();
  });
});

describe("UnitRow badge mutual-exclusion (reviewing vs autopilot/status)", () => {
  it("reviewing + autopilotPaused: REVIEWING… shown, Needs you and WAITING hidden", async () => {
    const s = session({ id: "mx1", status: "done", autopilotPaused: true });
    reviews.reviewing = { mx1: true };
    render(UnitRow, {
      session: s,
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText(m.criticbadge_reviewing())).toBeInTheDocument();
    await expect
      .element(page.getByText(m.session_autopilot_paused_label()))
      .not.toBeInTheDocument();
    await expect.element(page.getByText(m.status_done())).not.toBeInTheDocument();
  });

  it("verdict + autopilotPaused (not reviewing): Needs you and verdict shown, WAITING hidden", async () => {
    const s = session({ id: "mx2", status: "done", autopilotPaused: true });
    reviews.map = { mx2: { ...baseVerdict, sessionId: "mx2", decision: "commented" } };
    render(UnitRow, {
      session: s,
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText(m.session_autopilot_paused_label())).toBeInTheDocument();
    await expect.element(page.getByText(m.criticbadge_commented())).toBeInTheDocument();
    await expect.element(page.getByText(m.status_done())).not.toBeInTheDocument();
  });
});

describe("UnitRow quota-stalled badge", () => {
  it("shows the quota badge when quotaKind is set", async () => {
    render(UnitRow, {
      session: session({ id: "qb1", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      quotaKind: "rework",
    });
    await expect.element(page.getByText(m.unitrow_quota_rework())).toBeInTheDocument();
  });

  it("shows the correct label per quotaKind", async () => {
    render(UnitRow, {
      session: session({ id: "qb2", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      quotaKind: "review",
    });
    await expect.element(page.getByText(m.unitrow_quota_review())).toBeInTheDocument();
  });

  it("does NOT show the quota badge when quotaKind is null", async () => {
    render(UnitRow, {
      session: session({ id: "qb3", status: "idle" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText(m.unitrow_quota_rework())).not.toBeInTheDocument();
    await expect.element(page.getByText(m.unitrow_quota_review())).not.toBeInTheDocument();
    await expect.element(page.getByText(m.unitrow_quota_error())).not.toBeInTheDocument();
    await expect.element(page.getByText(m.unitrow_quota_plan())).not.toBeInTheDocument();
  });

  it("badge exposes its explanation to assistive tech (aria-description)", async () => {
    render(UnitRow, {
      session: session({ id: "qb4", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      quotaKind: "plan",
    });
    // The plan-gate fallback chip is a styled statusTip tooltip in the card, so its
    // explanation is exposed via aria-description (not a native title).
    const chip = page.getByText(m.unitrow_quota_plan());
    await expect.element(chip).toBeInTheDocument();
    await expect.element(chip).toHaveAttribute("aria-description", m.unitrow_quota_title());
  });

  it("opens the stalled-plan menu from the Plan stalled quota chip", async () => {
    const id = "qb5";
    planGates.map = { [id]: { ...baseGate, sessionId: id } };

    render(UnitRow, {
      session: session({ id, status: "blocked", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      quotaKind: "plan",
    });

    await page.getByRole("button", { name: m.unitrow_quota_plan() }).click();
    await expect.element(page.getByRole("menu", { name: m.plangate_menu_label() })).toBeVisible();
  });
});

describe("UnitRow hold subline", () => {
  it("truncates a long hold line on the inner .u-hold-text span", async () => {
    render(UnitRow, {
      session: session({ id: "h1" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold: {
        code: "autopilot-paused",
        params: {
          question:
            "Should I use the existing retry helper or write a bespoke backoff loop for this new queue consumer?",
        },
      },
    });
    const holdEl = document.body.querySelector(".u-hold");
    const textEl = document.body.querySelector(".u-hold-text");
    expect(holdEl, ".u-hold present").not.toBeNull();
    expect(textEl, ".u-hold-text present").not.toBeNull();
    expect(textEl?.textContent).toContain("Should I use the existing retry helper");
    const style = getComputedStyle(textEl as HTMLElement);
    expect(style.overflow).toBe("hidden");
    expect(style.textOverflow).toBe("ellipsis");
    expect(style.whiteSpace).toBe("nowrap");
  });
});

describe("UnitRow plan-gate hold CTA", () => {
  it("headline: awaiting-rereview line + Re-review button", async () => {
    const id = "hc1";
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "changes_requested",
        round: 1,
        cap: 3,
        dismissed: false,
        blocks: [],
        approved: false,
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect
      .element(page.getByText(m.hold_awaiting_rereview({ round: 1, cap: 3 })))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_rereview() }))
      .toBeInTheDocument();
  });

  it("Re-review CTA raises the failure toast on any error-* trigger outcome", async () => {
    const id = "hc-review-err";
    vi.mocked(reviewPlan).mockReset().mockResolvedValue("error-worktree");
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "changes_requested",
        round: 1,
        cap: 3,
        dismissed: false,
        blocks: [],
        approved: false,
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_rereview() }).click();
    await vi.waitFor(() => expect(reviewPlan).toHaveBeenCalledWith(id));
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.gitrail_review_plan_failed())).toBe(true),
    );
  });

  it("ready + Go arm: first click arms (Go?, no call yet), second click releases the gate", async () => {
    const id = "hc2";
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByRole("button", { name: m.hold_cta_go() })).toBeInTheDocument();
    await page.getByRole("button", { name: m.hold_cta_go() }).click();
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_go_arm() }))
      .toBeInTheDocument();
    expect(releasePlanGate).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.hold_cta_go_arm() }).click();
    expect(releasePlanGate).toHaveBeenCalledTimes(1);
    expect(releasePlanGate).toHaveBeenCalledWith(id, { planHash: baseGate.planHash });
  });

  it("no optimistic hide on a false release: Go CTA stays, persistent toast raised", async () => {
    const id = "hc3";
    vi.mocked(releasePlanGate).mockResolvedValue({ ok: false, code: null });
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_go() }).click();
    await page.getByRole("button", { name: m.hold_cta_go_arm() }).click();
    await vi.waitFor(() => expect(releasePlanGate).toHaveBeenCalledTimes(1));
    // Never optimistically hidden: the CTA disappears only when the WS gate update
    // arrives (it never did here), so it must still be present — not disarmed-as-success.
    await expect.element(page.getByRole("button", { name: m.hold_cta_go() })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.hold_cta_go_failed())).toBe(true),
    );
    const t = toasts.items.find((x) => x.text === m.hold_cta_go_failed())!;
    expect(t.durationMs).toBe(12000); // 12s failure — auto-dismisses
  });

  it("opens the plan panel instead of starting a plan that was edited (#4814)", async () => {
    const id = "hc-changed";
    vi.mocked(releasePlanGate).mockResolvedValue({ ok: false, code: "plan_changed" });
    planGates.map = {
      [id]: { ...baseGate, sessionId: id, decision: "approved", approved: true, blocks: [] },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_go() }).click();
    await page.getByRole("button", { name: m.hold_cta_go_arm() }).click();
    await expect.element(page.getByRole("dialog", { name: m.planpanel_title() })).toBeVisible();
    expect(toasts.items.some((t) => t.text === m.planpanel_plan_changed())).toBe(true);
    document.querySelectorAll(".overlay").forEach((el) => el.remove());
  });

  it("withheld Go (#3434): warning line with Retry Go and Go at planning effort", async () => {
    const id = "hc-es";
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
        effortSwitchError: "busy",
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning", executionEffort: "low" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect
      .element(page.getByText(m.effort_switch_withheld_busy({ effort: "Low" })))
      .toBeInTheDocument();
    // Both release the gate, so each arms first — one click never starts execution.
    vi.mocked(releasePlanGate).mockClear();
    await page.getByRole("button", { name: m.effort_switch_retry_go() }).click();
    expect(releasePlanGate).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.effort_switch_retry_go_arm() }).click();
    await vi.waitFor(() =>
      expect(releasePlanGate).toHaveBeenLastCalledWith(id, { planHash: baseGate.planHash }),
    );
    await page.getByRole("button", { name: m.effort_switch_go_planning() }).click();
    expect(releasePlanGate).toHaveBeenCalledTimes(1);
    await page.getByRole("button", { name: m.effort_switch_go_planning_arm() }).click();
    await vi.waitFor(() =>
      expect(releasePlanGate).toHaveBeenLastCalledWith(id, {
        planHash: baseGate.planHash,
        skipEffortSwitch: true,
      }),
    );
  });

  it("a not-restored notice never masks a hold line with its own CTA (#3434)", async () => {
    const id = "hc-es3";
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
        effortSwitchError: "restore_skipped",
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "executing", repoPath: "/repo/z" }),
      hold: { code: "ci-red", params: { pr: 42 } },
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_retry_ci() }))
      .toBeInTheDocument();
    expect(document.body.textContent).not.toContain(m.effort_switch_not_restored_title());
  });

  it("a Go refused with 409 unconfirmed names the cause in the toast (#3434)", async () => {
    const id = "hc-es2";
    vi.mocked(releasePlanGate).mockResolvedValue({ ok: false, code: "unconfirmed" });
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_go() }).click();
    await page.getByRole("button", { name: m.hold_cta_go_arm() }).click();
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.effort_switch_go_unconfirmed_toast())).toBe(
        true,
      ),
    );
  });

  it("ci-red hold: Retry CI arms then reruns via retryCi(repoPath, pr) (#1629)", async () => {
    const id = "hcci";
    render(UnitRow, {
      // non-planning session with a ci-red hold carrying its PR → R1b ci-retry
      session: session({ id, status: "idle", planPhase: "executing", repoPath: "/repo/z" }),
      hold: { code: "ci-red", params: { pr: 42 } },
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_retry_ci() }))
      .toBeInTheDocument();
    // First click only arms (touches CI) — label swaps, no call yet.
    await page.getByRole("button", { name: m.hold_cta_retry_ci() }).click();
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_retry_ci_arm() }))
      .toBeInTheDocument();
    expect(retryCi).not.toHaveBeenCalled();
    // Second click fires with the repo + PR from the hold.
    await page.getByRole("button", { name: m.hold_cta_retry_ci_arm() }).click();
    await vi.waitFor(() => expect(retryCi).toHaveBeenCalledTimes(1));
    expect(retryCi).toHaveBeenCalledWith("/repo/z", 42);
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.hold_cta_retry_ci_started())).toBe(true),
    );
  });

  it("epic-run-stopped hold: Start epic arms then starts the child's epic (#2735)", async () => {
    vi.mocked(updateEpic).mockClear();
    render(UnitRow, {
      session: session({
        id: "hepic",
        status: "idle",
        planPhase: "executing",
        repoPath: "/repo/e",
      }),
      hold: { code: "epic-run-stopped", params: { epic: 67, pr: 68 } },
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByText(m.hold_epic_run_stopped({ epic: 67 }))).toBeInTheDocument();
    await page.getByRole("button", { name: m.hold_cta_epic_start() }).click();
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_epic_start_arm() }))
      .toBeInTheDocument();
    expect(updateEpic).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.hold_cta_epic_start_arm() }).click();
    await vi.waitFor(() => expect(updateEpic).toHaveBeenCalledTimes(1));
    expect(updateEpic).toHaveBeenCalledWith("/repo/e", 67, { status: "running" });
  });

  it("epic-run-stopped line still selects the row on click (#2735)", async () => {
    const onselect = vi.fn();
    render(UnitRow, {
      session: session({ id: "hepic3", status: "idle", planPhase: "executing" }),
      hold: { code: "epic-run-stopped", params: { epic: 67, pr: 68 } },
      selected: false,
      nowMs: Date.now(),
      onselect,
    });
    await page.getByRole("button", { name: m.hold_epic_run_stopped({ epic: 67 }) }).click();
    expect(onselect).toHaveBeenCalledWith("hepic3", "card");
    document.querySelector<HTMLButtonElement>(".unit-hit")!.click();
    expect(onselect).toHaveBeenNthCalledWith(2, "hepic3", "card");
  });

  it("epic-run-stopped hold under a paused leader: Resume targets the leader (#2735)", async () => {
    vi.mocked(updateEpic).mockClear();
    render(UnitRow, {
      session: session({
        id: "hepic2",
        status: "idle",
        planPhase: "executing",
        repoPath: "/repo/e",
      }),
      hold: { code: "epic-run-stopped", params: { epic: 67, pr: 68, leadEpic: 80 } },
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_epic_resume() }).click();
    await page.getByRole("button", { name: m.hold_cta_epic_resume_arm() }).click();
    await vi.waitFor(() =>
      expect(updateEpic).toHaveBeenCalledWith("/repo/e", 80, { status: "running" }),
    );
  });

  it("ci-red hold: retryCi throwing raises a persistent alert toast (#1629)", async () => {
    const id = "hcci2";
    vi.mocked(retryCi).mockRejectedValue(new Error("boom"));
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "executing" }),
      hold: { code: "ci-red", params: { pr: 7 } },
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_retry_ci() }).click();
    await page.getByRole("button", { name: m.hold_cta_retry_ci_arm() }).click();
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.hold_cta_retry_ci_failed())).toBe(true),
    );
    const t = toasts.items.find((x) => x.text === m.hold_cta_retry_ci_failed())!;
    expect(t.durationMs).toBe(12000); // 12s failure — auto-dismisses
  });

  it("busy: disables the CTA until the pending release settles", async () => {
    const id = "hc4";
    let resolve!: (v: { ok: true }) => void;
    vi.mocked(releasePlanGate).mockReturnValue(
      new Promise<{ ok: true }>((r) => {
        resolve = r;
      }),
    );
    planGates.map = {
      [id]: {
        ...baseGate,
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        cap: 3,
        dismissed: false,
        blocks: [],
      },
    };
    render(UnitRow, {
      session: session({ id, status: "idle", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await page.getByRole("button", { name: m.hold_cta_go() }).click(); // arm
    await page.getByRole("button", { name: m.hold_cta_go_arm() }).click(); // fire (disarms sync)
    const btn = page.getByRole("button", { name: m.hold_cta_go() });
    await expect.element(btn).toBeDisabled();
    resolve({ ok: true });
    await expect.element(btn).not.toBeDisabled();
  });
});

describe("UnitRow answer CTA (non-plan hold)", () => {
  it("renders an Answer CTA for an autopilot-paused row and click calls onselect", async () => {
    let selected: string | null = null;
    render(UnitRow, {
      session: session({ id: "ap1", planPhase: "executing", status: "idle" }),
      selected: false,
      nowMs: Date.now(),
      onselect: (id: string) => (selected = id),
      hold: { code: "autopilot-paused" },
    });
    const btn = page.getByTitle(m.hold_cta_answer_reply_title());
    await expect.element(btn).toBeInTheDocument();
    await btn.click();
    expect(selected).toBe("ap1");
  });
});

describe("UnitRow open-browser CTA (login request, #2882)", () => {
  it("renders Open browser for a login-request hold and click calls onopenbrowser", async () => {
    let opened: string | null = null;
    let selects = 0;
    render(UnitRow, {
      session: session({ id: "lr1", planPhase: "executing", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => selects++,
      onopenbrowser: (id: string) => (opened = id),
      hold: { code: "login-request", params: { host: "a.example" } },
    });
    await expect.element(page.getByText(m.hold_login_request({ host: "a.example" }))).toBeVisible();
    const btn = page.getByTitle(m.hold_cta_open_browser_title());
    await btn.click();
    expect(opened).toBe("lr1");
    expect(selects).toBe(0);
  });

  it("offers Pop out beside Open browser, opening the pop-out tab (#2896)", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    let selects = 0;
    try {
      render(UnitRow, {
        session: session({ id: "lr2", planPhase: "executing", status: "running" }),
        selected: false,
        nowMs: Date.now(),
        onselect: () => selects++,
        hold: { code: "login-request", params: { host: "a.example" } },
      });
      await page.getByTitle(m.hold_cta_popout_browser_title()).click();
      expect(open).toHaveBeenCalledWith("/browser/lr2", "_blank", "noopener,noreferrer");
      expect(selects).toBe(0);
    } finally {
      open.mockRestore();
    }
  });

  it("shows no Pop out for other holds", async () => {
    render(UnitRow, {
      session: session({ id: "lr3", planPhase: "executing", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold: { code: "ci-red", params: { pr: 9 } },
    });
    expect(page.getByTitle(m.hold_cta_popout_browser_title()).elements()).toHaveLength(0);
  });
});

describe("UnitRow manual-steps chip", () => {
  // The chip's text content (the count) bubbles into the accessible name too, so match it
  // precisely by its title attribute rather than the ambiguous role+name (same pattern as the
  // Preview badge tests above).
  it("is a button and fires onshowowed with the session id, not onselect, when clicked", async () => {
    let shown: string | null = null;
    let selects = 0;
    render(UnitRow, {
      session: session({
        id: "ms1",
        manualSteps: [{ id: "m1", text: "do a thing", postMerge: true }],
      }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => selects++,
      onshowowed: (id: string) => (shown = id),
    });
    await page.getByTitle(m.unitrow_manual_steps_link()).click();
    expect(shown).toBe("ms1");
    // the chip stops propagation, so the row's own select doesn't also fire
    expect(selects).toBe(0);
  });

  it("stays a static span (no button) when onshowowed is not provided", async () => {
    render(UnitRow, {
      session: session({
        id: "ms2",
        manualSteps: [{ id: "m1", text: "do a thing", postMerge: true }],
      }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.element(page.getByTitle(m.unitrow_manual_steps_link())).not.toBeInTheDocument();
    await expect.element(page.getByText(m.unitrow_manual_steps({ count: 1 }))).toBeInTheDocument();
  });

  // #1478: on a merged/closed card the auto-merge gate the Ack CTA used to clear no longer
  // exists, so it must not render there; the count chip becomes the actual resolution route
  // and gets a verb label on merged cards to read as the action.
  it("open card: shows the Ack CTA and the neutral count-chip label", async () => {
    let acked: string | null = null;
    let shown: string | null = null;
    render(UnitRow, {
      session: session({
        id: "ms3",
        manualSteps: [{ id: "m1", text: "do a thing", postMerge: false }],
        manualStepsAckedAt: null,
      }),
      git: { state: "open" } as never,
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onackmanualsteps: (id: string) => (acked = id),
      onshowowed: (id: string) => (shown = id),
    });
    const ackBtn = page.getByTitle(m.unitrow_ack_manual_steps());
    await expect.element(ackBtn).toBeInTheDocument();
    await ackBtn.click();
    expect(acked).toBe("ms3");
    await expect.element(page.getByText(m.unitrow_manual_steps({ count: 1 }))).toBeInTheDocument();
    expect(shown).toBe(null);
  });

  it("merged card: hides the Ack CTA and verb-labels the count chip → onshowowed", async () => {
    let acked: string | null = null;
    let shown: string | null = null;
    render(UnitRow, {
      session: session({
        id: "ms4",
        manualSteps: [{ id: "m1", text: "do a thing", postMerge: false }],
        manualStepsAckedAt: null,
      }),
      git: { state: "merged" } as never,
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onackmanualsteps: (id: string) => (acked = id),
      onshowowed: (id: string) => (shown = id),
    });
    await expect.element(page.getByTitle(m.unitrow_ack_manual_steps())).not.toBeInTheDocument();
    const chip = page.getByText(m.unitrow_resolve_manual_steps({ count: 1 }));
    await expect.element(chip).toBeInTheDocument();
    await chip.click();
    expect(shown).toBe("ms4");
    expect(acked).toBe(null);
  });

  it("closed card: hides the Ack CTA and keeps the neutral count-chip label → onshowowed", async () => {
    let acked: string | null = null;
    let shown: string | null = null;
    render(UnitRow, {
      session: session({
        id: "ms5",
        manualSteps: [{ id: "m1", text: "do a thing", postMerge: false }],
        manualStepsAckedAt: null,
      }),
      git: { state: "closed" } as never,
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onackmanualsteps: (id: string) => (acked = id),
      onshowowed: (id: string) => (shown = id),
    });
    await expect.element(page.getByTitle(m.unitrow_ack_manual_steps())).not.toBeInTheDocument();
    const chip = page.getByText(m.unitrow_manual_steps({ count: 1 }));
    await expect.element(chip).toBeInTheDocument();
    await chip.click();
    expect(shown).toBe("ms5");
    expect(acked).toBe(null);
  });
});

describe("UnitRow stepper bar", () => {
  // A running session makes showStepper true, so the .stepper <button> renders.
  function renderRunning(onselect: (id: string) => void): HTMLButtonElement {
    render(UnitRow, {
      session: session({ id: "step-1", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect,
    });
    return document.querySelector("button.stepper") as HTMLButtonElement;
  }

  it("is pointer-targetable above the .unit-hit overlay and opens the legend on hover", async () => {
    const stepper = renderRunning(() => {});
    expect(stepper, "stepper button renders for a running session").not.toBeNull();
    const r = stepper.getBoundingClientRect();

    // (a) TARGETING — at the bar centre the pointer lands on the raised stepper,
    // not the transparent .unit-hit click overlay (it did before the z-index fix).
    const hit = document.elementFromPoint(
      r.left + r.width / 2,
      r.top + r.height / 2,
    ) as HTMLElement;
    expect(stepper.contains(hit) || hit === stepper, "centre targets the stepper").toBe(true);
    expect(hit.closest(".unit-hit"), "centre is not the overlay").toBeNull();

    // (b) OPENING — the hover entry the overlay used to swallow now opens the legend.
    stepper.dispatchEvent(
      new PointerEvent("pointerenter", { pointerType: "mouse", bubbles: true }),
    );
    await vi.waitFor(() => {
      const tip = stepper.getAttribute("aria-describedby");
      expect(document.getElementById(tip!)?.matches(":popover-open"), "legend opens on hover").toBe(
        true,
      );
    });
  });

  it("clicking the bar selects the row exactly once, while hover does not select", async () => {
    const selected: string[] = [];
    const stepper = renderRunning((id) => selected.push(id));

    // Hover explains — it must NOT select the row.
    stepper.dispatchEvent(
      new PointerEvent("pointerenter", { pointerType: "mouse", bubbles: true }),
    );
    expect(selected, "hover does not select").toEqual([]);

    // Click activates the row exactly once (no dead zone from the raise).
    stepper.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(selected, "click forwards exactly one onselect(session.id)").toEqual(["step-1"]);
  });

  it("the enlarged ::before halo (outside the visible 3px bar) targets the stepper and forwards one onselect on click", async () => {
    const selected: string[] = [];
    const stepper = renderRunning((id) => selected.push(id));
    const r = stepper.getBoundingClientRect();

    // A point 4px BELOW the 3px bar — inside the ::before halo (inset -8px), outside
    // the visible segments. Without the enlarged pseudo this resolves to .unit-hit.
    const hx = r.left + r.width / 2;
    const hy = r.bottom + 4;
    const halo = document.elementFromPoint(hx, hy) as HTMLElement;
    expect(halo?.closest(".stepper"), "halo point targets the stepper").toBe(stepper);
    expect(halo.closest(".unit-hit"), "halo is not the overlay").toBeNull();

    // Hovering the halo opens the legend.
    stepper.dispatchEvent(
      new PointerEvent("pointerenter", { pointerType: "mouse", bubbles: true }),
    );
    await vi.waitFor(() => {
      const tip = stepper.getAttribute("aria-describedby");
      expect(document.getElementById(tip!)?.matches(":popover-open")).toBe(true);
    });

    // Clicking the halo selects the row exactly once.
    halo.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(selected, "halo click forwards exactly one onselect").toEqual(["step-1"]);
  });
});

describe("UnitRow awaits-operator attention wash", () => {
  const unitEl = (id: string) => document.querySelector(`[data-unit-id="${id}"]`) as HTMLElement;

  // Resolve a CSS color expression to its computed rgb() so the composition test can
  // compare against the plain selected surface without pinning a literal value.
  function resolvedBackgroundColor(cssValue: string): string {
    const el = document.createElement("div");
    el.style.background = cssValue;
    document.body.appendChild(el);
    const color = getComputedStyle(el).backgroundColor;
    el.remove();
    return color;
  }

  const renderHold = (id: string, hold: HoldReason | undefined, extra: Partial<Session> = {}) =>
    render(UnitRow, {
      session: session({ id, status: "idle", ...extra }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold,
    });

  it("applies .awaits-operator for a parked plan-rework hold", () => {
    renderHold("aw-plan", { code: "plan-rework", params: { round: 2, cap: 5 } });
    expect(unitEl("aw-plan").classList.contains("awaits-operator")).toBe(true);
  });

  it("applies .awaits-operator for a blocked-menu hold", () => {
    render(UnitRow, {
      session: session({ id: "aw-menu", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold: { code: "blocked-menu" },
    });
    expect(unitEl("aw-menu").classList.contains("awaits-operator")).toBe(true);
  });

  it("does NOT apply for excluded holds (ci-red / critic-rework / merging)", () => {
    for (const [id, code] of [
      ["aw-ci", "ci-red"],
      ["aw-critic", "critic-rework"],
      ["aw-merging", "merging"],
    ] as const) {
      renderHold(id, { code });
      expect(unitEl(id).classList.contains("awaits-operator"), code).toBe(false);
    }
  });

  it("does NOT apply when there is no hold", () => {
    renderHold("aw-none", undefined);
    expect(unitEl("aw-none").classList.contains("awaits-operator")).toBe(false);
  });

  it("does NOT apply while running — the agent is the actor (e.g. active plan rework)", () => {
    // The server emits plan-rework for a still-running planning session that is
    // actively addressing changes; that is the agent's turn, not the operator's.
    render(UnitRow, {
      session: session({ id: "aw-running", status: "running", planPhase: "planning" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold: { code: "plan-rework", params: { round: 2, cap: 5 } },
    });
    expect(unitEl("aw-running").classList.contains("awaits-operator")).toBe(false);
  });

  it("does NOT apply to a working-while-blocked session (display-running, mid-turn)", () => {
    render(UnitRow, {
      session: session({ id: "aw-wb", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold: { code: "blocked-menu" },
      workingBlocked: { "aw-wb": true },
    });
    expect(unitEl("aw-wb").classList.contains("awaits-operator")).toBe(false);
  });

  it("does NOT apply to a readyToMerge card even under an otherwise-included hold (green ✓ guard)", () => {
    renderHold("aw-ready", { code: "plan-rework" }, { readyToMerge: true });
    expect(unitEl("aw-ready").classList.contains("awaits-operator")).toBe(false);
  });

  it("composes with selection: keeps both classes and a wash-tinted background", () => {
    render(UnitRow, {
      session: session({ id: "aw-sel", status: "idle" }),
      selected: true,
      nowMs: Date.now(),
      onselect: () => {},
      hold: { code: "plan-rework", params: { round: 2, cap: 5 } },
    });
    const unit = unitEl("aw-sel");
    expect(unit.classList.contains("awaits-operator")).toBe(true);
    expect(unit.classList.contains("sel")).toBe(true);
    // the wash is composited INTO the selected background, so it differs from the
    // plain selected surface (--color-sel) and is not transparent.
    const bg = getComputedStyle(unit).backgroundColor;
    expect(bg).not.toBe(resolvedBackgroundColor("var(--color-sel)"));
    expect(bg).not.toBe("rgba(0, 0, 0, 0)");
  });
});

describe("UnitRow repo settings (#3443)", () => {
  afterEach(() => {
    repoSettingsWindow.target = null;
  });

  it("opens the repo settings window for the session's repo from the open block", async () => {
    render(UnitRow, {
      session: session({ id: "rs-row", name: "rs row", repoPath: "/work/murmur" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      oncleanTerminal: vi.fn(),
    });
    const hit = page.getByRole("button", { name: m.unit_open_aria({ name: "rs row" }) }).element();
    hit.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );

    // Repo settings sits in the open block right after the clean terminal, the repo noted beside it.
    const settings = page.getByRole("menuitem", { name: m.reposettings_menu_open() });
    await expect.element(settings).toBeVisible();
    const block = settings.element().closest(".cm-group")!;
    expect(
      Array.from(block.querySelectorAll(".cm-item .cm-label")).map((l) => l.textContent),
    ).toEqual([m.cardmenu_clean_terminal(), m.reposettings_menu_open()]);
    expect(settings.element().querySelector(".cm-note")!.textContent).toBe("murmur");
    await settings.click();

    expect(repoSettingsWindow.target).toMatchObject({ repoPath: "/work/murmur" });
    expect(repoSettingsWindow.target?.opener).toBe(hit);
    expect(document.querySelector(".ctx-menu"), "menu closed").toBeNull();
  });
});

describe("UnitRow stop agent action", () => {
  function openMenu(rowName: string) {
    page
      .getByRole("button", { name: m.unit_open_aria({ name: rowName }) })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
  }

  it("offers Stop agent on a running row and interrupts that session id, toasting the outcome", async () => {
    render(UnitRow, {
      session: session({ id: "run-row", name: "run row", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });

    openMenu("run row");
    // one click, no arm — the item fires straight away
    await page.getByRole("menuitem", { name: m.cardmenu_stop() }).click();

    expect(interruptSession).toHaveBeenCalledWith("run-row");
    // The toast container isn't mounted in an isolated row render — assert on the store.
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.cardmenu_stop_toast({ name: "run row" }))).toBe(
        true,
      ),
    );
  });

  it("offers Stop agent on a blocked row flagged working (display-running)", async () => {
    render(UnitRow, {
      session: session({ id: "wb-row", name: "wb row", status: "blocked" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      workingBlocked: { "wb-row": true },
      onrename: vi.fn(),
    });

    openMenu("wb row");
    await expect
      .element(page.getByRole("menuitem", { name: m.cardmenu_stop() }))
      .toBeInTheDocument();
  });

  it("does not offer Stop agent on an idle row", async () => {
    render(UnitRow, {
      session: session({ id: "idle-row", name: "idle row", status: "idle" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onrename: vi.fn(), // something else to open the menu with
    });

    openMenu("idle row");
    await expect.element(page.getByText(m.cardmenu_rename())).toBeInTheDocument();
    await expect.element(page.getByText(m.cardmenu_stop())).not.toBeInTheDocument();
  });

  it("does not offer Stop agent on an idle row flagged background-busy", async () => {
    render(UnitRow, {
      session: session({ id: "bg-row", name: "bg row", status: "idle" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      backgroundBusy: { "bg-row": true },
      onrename: vi.fn(),
    });

    openMenu("bg row");
    await expect.element(page.getByText(m.cardmenu_rename())).toBeInTheDocument();
    await expect.element(page.getByText(m.cardmenu_stop())).not.toBeInTheDocument();
  });

  it("a 404 (dead pane) surfaces the failure toast instead of throwing", async () => {
    vi.mocked(interruptSession).mockRejectedValue(new Error("interrupt failed (404)"));
    render(UnitRow, {
      session: session({ id: "dead-row", name: "dead row", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });

    openMenu("dead row");
    await page.getByRole("menuitem", { name: m.cardmenu_stop() }).click();

    await vi.waitFor(() =>
      expect(
        toasts.items.some((t) => t.text === m.cardmenu_stop_failed({ name: "dead row" })),
      ).toBe(true),
    );
  });
});

describe("UnitRow ask-the-assistant action (#1446)", () => {
  function openMenu(rowName: string) {
    page
      .getByRole("button", { name: m.unit_open_aria({ name: rowName }) })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
  }

  it("offers Ask the assistant on a live row and hands over its desig", async () => {
    const onaskassistant = vi.fn();
    render(UnitRow, {
      session: session({ id: "ask-row", name: "ask row", desig: "TASK-31" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onaskassistant,
    });

    openMenu("ask row");
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith("TASK-31");
    // the action closes the menu like every other item
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it.each([
    ["a clean-terminal row", { terminal: true }],
    ["an archived row", { status: "archived", archivedAt: 1 }],
  ] as const)("does not offer it on %s", async (_, partial) => {
    render(UnitRow, {
      session: session({ id: "no-ask", name: "no ask", ...partial }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      onaskassistant: vi.fn(),
      onrename: vi.fn(), // something else to open the menu with
    });

    openMenu("no ask");
    await expect.element(page.getByText(m.cardmenu_rename())).toBeInTheDocument();
    await expect.element(page.getByText(m.operator_assistant_ask())).not.toBeInTheDocument();
  });
});

// The list's job after a global jump: say unmistakably WHICH session is selected. The cues
// are asserted through computed style (app.css is imported above), not class names, so a
// rule that stops applying — a renamed token, a specificity collision with the attention
// wash — fails here rather than shipping a silently flat row.
describe("UnitRow selection cues", () => {
  const unit = (screen: { container: HTMLElement }, id: string) =>
    screen.container.querySelector(`[data-unit-id="${id}"]`) as HTMLElement;
  // resolve a colour token to the computed rgb() string the browser compares against
  const token = (name: string, prop: "color" | "backgroundColor" = "color") => {
    const probe = document.createElement("span");
    probe.style[prop] = `var(${name})`;
    document.body.append(probe);
    const v = getComputedStyle(probe)[prop];
    probe.remove();
    return v;
  };

  it("selected: a cursor line — sel ground + bright hairlines, no side rule", async () => {
    const screen = await render(UnitRow, {
      session: session({ id: "sel-row", name: "sel row", status: "running" }),
      selected: true,
      nowMs: Date.now(),
      onselect: () => {},
    });
    const el = () => unit(screen, "sel-row");
    await expect
      .poll(() => getComputedStyle(el()).backgroundColor)
      .toBe(token("--color-sel", "backgroundColor"));
    expect(getComputedStyle(el()).borderTopColor).toBe(token("--color-line-bright"));
    expect(getComputedStyle(el()).boxShadow).toContain(token("--color-line-bright"));
    expect(getComputedStyle(el(), "::before").content).toBe("none");
    expect(getComputedStyle(el(), "::after").content).toBe("none");
  });

  it("unselected: plain ledger row — hairline above, no side rule, no ground", async () => {
    const screen = await render(UnitRow, {
      session: session({ id: "plain-row", name: "plain row", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    const el = () => unit(screen, "plain-row");
    await expect.poll(() => getComputedStyle(el()).borderTopColor).toBe(token("--color-line"));
    expect(getComputedStyle(el()).borderLeftWidth).toBe("0px");
    expect(getComputedStyle(el()).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(el(), "::before").content).toBe("none");
  });

  it("idle names recede to ink; working names stay bright", async () => {
    const idle = await render(UnitRow, {
      session: session({ id: "idle-row", name: "idle row", status: "idle" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    const working = await render(UnitRow, {
      session: session({ id: "busy-row", name: "busy row", status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });
    const name = (s: { container: HTMLElement }, id: string) =>
      unit(s, id).querySelector(".name") as HTMLElement;
    await expect
      .poll(() => getComputedStyle(name(idle, "idle-row")).color)
      .toBe(token("--color-ink"));
    expect(getComputedStyle(name(working, "busy-row")).color).toBe(token("--color-ink-bright"));
  });

  it("jumpFlash outlines the row; without it there is no outline", async () => {
    const flashed = await render(UnitRow, {
      session: session({ id: "flash-row", name: "flash row" }),
      selected: true,
      jumpFlash: true,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.poll(() => getComputedStyle(unit(flashed, "flash-row")).outlineWidth).toBe("2px");

    const calm = await render(UnitRow, {
      session: session({ id: "calm-row", name: "calm row" }),
      selected: true,
      nowMs: Date.now(),
      onselect: () => {},
    });
    await expect.poll(() => getComputedStyle(unit(calm, "calm-row")).outlineStyle).toBe("none");
  });

  // The environment tooltip must remain reachable on its own text without obstructing the
  // adjacent task-id button, including after a click pins the explanation open.
  it("the task-id button stays clickable while the meta environment tooltip is open", async () => {
    render(UnitRow, { session: session({ id: "meta-tip" }), onselect: () => {} } as never);
    const environment = page.getByText(`· ${m.newtask_model_default()}`, { exact: true });
    await environment.hover();
    await expect.element(page.getByRole("tooltip")).toBeVisible();
    await page.getByRole("tooltip").hover();
    await expect.element(page.getByRole("tooltip")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector(".status-tip:popover-open")).toBeNull();
    await environment.click();
    await expect.element(page.getByRole("tooltip")).toBeVisible();
    await page.getByRole("button", { name: "TASK-01" }).click({ timeout: 3000 });
    await expect.element(page.getByRole("menuitem", { name: m.taskid_copy() })).toBeVisible();
    expect(document.querySelector(".status-tip:popover-open")).toBeNull();
  });
});

describe("UnitRow issue reference", () => {
  it("names the issue the session was spawned for, ahead of its PR badge", () => {
    render(UnitRow, {
      session: session({ id: "with-issue", issueNumber: 2244 }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      git: { kind: "github", state: "open", number: 2245, checks: "none" } as GitState,
    });

    const chips = [...document.querySelectorAll(".issue-badge, .pr-badge")].map((el) =>
      el.textContent?.trim(),
    );
    expect(chips).toEqual(["#2244", m.prbadge_open({ number: 2245 })]);
  });

  it("shows no issue chip on a session launched without one", () => {
    render(UnitRow, {
      session: session({ id: "no-issue", issueNumber: null }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
    });

    expect(document.querySelector(".issue-badge")).toBeNull();
  });
});

describe("UnitRow merged PR reference", () => {
  it("keeps the merged PR's number and link beside the Stepper's Merged chip", async () => {
    const onselect = vi.fn();
    render(UnitRow, {
      session: session({ id: "merged-pr", status: "done" }),
      selected: false,
      nowMs: Date.now(),
      onselect,
      git: {
        kind: "github",
        state: "merged",
        number: 3820,
        url: "https://example.test/pr/3820",
        checks: "success",
        deployConfigured: false,
      } as GitState,
    });

    await expect.element(page.getByText(m.activity_merged(), { exact: true })).toBeVisible();
    const link = page.getByRole("link", { name: m.prbadge_merged_open_label({ number: 3820 }) });
    await expect.element(link).toHaveTextContent(m.prbadge_merged_pr({ number: 3820 }));
    await expect.element(link).toHaveAttribute("href", "https://example.test/pr/3820");

    const anchor = document.querySelector<HTMLAnchorElement>("a.pr-badge")!;
    // Keep the browser on the test page: only "opening the PR does not select the card" is tested.
    anchor.addEventListener("click", (e) => e.preventDefault());
    anchor.click();
    expect(onselect).not.toHaveBeenCalled();
  });
});

// ── cold-resume chip (#2042) ────────────────────────────────────────────────
// The Herd is where the operator PICKS which session to resume, so the chip has to be here — the
// status bar only ever shows the session already open. Gated on the row's own `nowMs` tick.

describe("UnitRow cold-resume chip", () => {
  const HOUR = 3_600_000;

  /** A session parked with a cold, expensive reading: 180k context, ~1.6 weighted units. */
  function coldSession(partial: Partial<Session> = {}): Session {
    return session({
      id: "cold",
      status: "idle",
      contextTokens: 180_000,
      coldResumeAt: Date.now() - HOUR,
      resumeCostUnits: 1.572,
      ...partial,
    });
  }

  function renderRow(s: Session, nowMs = Date.now()) {
    render(UnitRow, { session: s, selected: false, nowMs, onselect: () => {} });
    return document.querySelector(".chip-cold-resume");
  }

  it("shows the priced chip once the cache has expired", () => {
    const chip = renderRow(coldSession());
    expect(chip?.textContent?.replace(/\s+/g, " ").trim()).toBe("⚠ cold · ≈1.6 units");
  });

  // "cold · ≈1.6 units" is jargon on first meeting, so the chip has to answer both questions an
  // operator actually has: what is true of THIS session, and why Shepherd is telling them. The
  // native title it used to carry reached a resting mouse only; aria-description reaches AT too.
  it("carries the reading AND the rationale, with no native title left to double up", async () => {
    const chip = renderRow(coldSession()) as HTMLElement;
    await vi.waitFor(() => expect(chip.hasAttribute("aria-description")).toBe(true));
    const explanation = chip.getAttribute("aria-description") ?? "";
    expect(explanation).toContain("180k");
    expect(explanation).toContain(m.tooltip_cold_choice_body());
    expect(chip.hasAttribute("title")).toBe(false);
  });

  // Still a plain <span> with no nested button competing for the row's tap — but no longer mute:
  // statusTip raises it above the .unit-hit overlay so hover/click land on the chip, and swallows
  // the click so reading the explanation never doubles as selecting the row.
  it("reveals the explanation on hover without letting the click reach the row", async () => {
    const chip = renderRow(coldSession()) as HTMLElement;
    expect(chip.tagName).toBe("SPAN");
    expect(chip.querySelector("button")).toBeNull();

    chip.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse", bubbles: true }));
    await vi.waitFor(() => {
      const tip = document.querySelector(".status-tip:popover-open");
      expect(tip?.textContent).toContain(m.tooltip_cold_choice_body());
      // Structured content keeps the cost and the choices independently scannable.
      expect(tip?.querySelector(".tooltip-title")?.textContent).toBe(m.tooltip_cold_title());
      expect(tip?.querySelectorAll(".tooltip-section")).toHaveLength(2);
      expect(tip?.querySelector(".tooltip-label")?.textContent).toContain("1.6");
      expect(tip?.classList.contains("status-tip-wide")).toBe(true);
    });

    const rowClick = vi.fn();
    document.querySelector(".unit")?.addEventListener("click", rowClick);
    chip.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("stays silent while the cache is still warm", () => {
    expect(renderRow(coldSession({ coldResumeAt: Date.now() + HOUR }))).toBeNull();
  });

  it("stays silent below the cost floor", () => {
    expect(renderRow(coldSession({ contextTokens: 60_000, resumeCostUnits: 0.4 }))).toBeNull();
  });

  it("stays silent when the session was never parked with a reading", () => {
    expect(
      renderRow(coldSession({ contextTokens: null, coldResumeAt: null, resumeCostUnits: null })),
    ).toBeNull();
  });

  // The stale-warning guard: a reading stranded by a crash between the park and resume edges sits
  // permanently in the past, so "now > coldResumeAt" alone would pin the chip across live work.
  it("stays silent on a RUNNING session even with a past coldResumeAt still on the row", () => {
    expect(renderRow(coldSession({ status: "running" }))).toBeNull();
  });

  it("appears on a blocked session — waiting on the operator goes cold like idling does", () => {
    expect(renderRow(coldSession({ status: "blocked" }))).not.toBeNull();
  });
});

describe("UnitRow mirrored session (#2762)", () => {
  const host = { instanceId: "m1", name: "MacBook", platform: "macos" };
  const remote = (over: Partial<Session> = {}) =>
    session({
      id: "r1",
      name: "remote one",
      desig: "TASK-07",
      status: "running",
      host,
      connection: { state: "connected", since: Date.now() },
      ...over,
    });

  afterEach(() => vi.restoreAllMocks());

  const contextMenu = () =>
    page
      .getByRole("button", { name: m.unit_open_aria({ name: "remote one" }) })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );

  it("names its machine and qualifies its label without reading this machine", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(UnitRow, { session: remote(), selected: false, nowMs: Date.now(), onselect: () => {} });

    await expect
      .element(page.getByRole("img", { name: m.remote_runs_on({ machine: "MacBook" }) }))
      .toBeInTheDocument();
    await expect.element(page.getByText("MacBook · TASK-07")).toBeInTheDocument();
    // Nothing about it is read from this machine.
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/api/sessions/r1"))).toBe(
      false,
    );
  });

  it("opens the task action menu on the qualified designation", async () => {
    const onselect = vi.fn();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const fetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "/api/sessions/r1/recommend-prompt") {
        return Response.json({ prompt: "Run the tests" });
      }
      return fetch(url, init);
    });
    const s = remote();
    render(UnitRow, { session: s, selected: true, nowMs: Date.now(), onselect });

    const taskId = page.getByRole("button", {
      name: m.taskid_button_title({ desig: "MacBook · TASK-07" }),
    });
    // A pointer over the machine badge opens its tooltip across the designation.
    await page.getByRole("img", { name: m.remote_runs_on({ machine: "MacBook" }) }).hover();
    await expect.element(page.getByRole("tooltip")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".status-tip:popover-open")).toBeNull();
    await taskId.click();
    await expect
      .element(page.getByRole("menuitem", { name: m.taskid_recommend_opus() }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(taskId).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await page.getByRole("menuitem", { name: m.taskid_copy() }).click();
    expect(writeText).toHaveBeenCalledWith(
      m.taskid_copy_payload({
        label: "MacBook · TASK-07 (remote one)",
        repoPath: s.repoPath,
        branch: s.branch!,
        worktreePath: s.worktreePath,
      }),
    );

    await taskId.click();
    await page.getByRole("menuitem", { name: m.taskid_recommend_gpt() }).click();
    await expect
      .element(page.getByRole("textbox", { name: m.recommend_result_hint() }))
      .toHaveValue("Run the tests");
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/sessions/r1/recommend-prompt",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ provider: "codex", model: "gpt-5.5" }),
      }),
    );
    expect(onselect).not.toHaveBeenCalled();
  });

  it("offers only what its machine is sent — Stop and Decommission — while connected (#2765)", async () => {
    const ondecommission = vi.fn();
    render(UnitRow, {
      // readyToMerge: a local row would offer Mark ready — the remote menu must not.
      session: remote({ claudeSessionId: "c1", readyToMerge: true }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      ondecommission,
      // Callbacks a machine group never passes; even if one did, the remote menu ignores them.
      onrename: () => {},
      onamend: () => {},
    });

    contextMenu();
    await expect.element(page.getByRole("menu")).toBeInTheDocument();
    const items = page
      .getByRole("menuitem")
      .elements()
      .map((el) => el.querySelector(".cm-label")?.textContent);
    expect(items).toEqual([m.cardmenu_stop(), m.cardmenu_decommission()]);
    expect(page.getByRole("menuitemcheckbox").query()).toBeNull();
    // The context line names the machine; a closing line, not an item, says where the rest is.
    expect(document.querySelector(".cm-head")!.textContent).toContain(
      m.ctxmenu_state_on_host({ state: m.ctxmenu_state_working(), host: "MacBook" }),
    );
    const foot = document.querySelector<HTMLElement>(".cm-foot")!;
    expect(foot.textContent).toBe(m.ctxmenu_session_remote_more({ host: "MacBook" }));
    expect(foot.closest("button")).toBeNull();
    await page.getByRole("menuitem", { name: m.cardmenu_stop() }).click();
    expect(interruptSession).toHaveBeenCalledWith("r1");

    // The ✕ arms, then archives through the page's decommission. Native clicks: the ✕ is only
    // revealed on hover, which the activity strip's cells sit over in this bare render.
    const decom = page.getByRole("button", { name: m.viewport_decommission_aria() });
    await expect.element(decom).not.toHaveAttribute("aria-disabled");
    (decom.element() as HTMLElement).click();
    const confirm = page.getByRole("button", { name: m.viewport_confirm_decommission() });
    await expect.element(confirm).toBeInTheDocument();
    (confirm.element() as HTMLElement).click();
    expect(ondecommission).toHaveBeenCalledWith("r1");
  });

  it("opens its review feedback while connected; read-only once disconnected (#4139)", async () => {
    const { reviewFeedback } = await import("#lib/review-feedback.svelte.js");
    const item = {
      id: "rc:1",
      kind: "rc" as const,
      author: "alice",
      isBot: false,
      body: "fix",
      createdAt: 1000,
      status: "pending" as const,
      sentAt: null,
      sentBy: null,
    };
    reviewFeedback.applyRemote({ id: "r1", pending: [item], autoPaused: false });
    try {
      const props = { selected: false, nowMs: Date.now(), onselect: () => {} };
      const { rerender } = await render(UnitRow, { ...props, session: remote() });
      const badge = page.getByRole("button", { name: m.reviewfeedback_badge_one() });
      (badge.element() as HTMLElement).click();
      await expect
        .element(page.getByRole("dialog", { name: m.reviewfeedback_title() }))
        .toBeInTheDocument();
      await page.getByRole("button", { name: m.common_close() }).click();
      await rerender({
        ...props,
        session: remote({ connection: { state: "disconnected", since: Date.now() } }),
      });
      await expect
        .element(page.getByRole("img", { name: m.reviewfeedback_badge_one() }))
        .toBeInTheDocument();
    } finally {
      reviewFeedback.remote = {};
    }
  });

  it("offers no action while its machine is disconnected, and says why", async () => {
    const onselect = vi.fn();
    render(UnitRow, {
      session: remote({ connection: { state: "disconnected", since: Date.now() } }),
      selected: false,
      nowMs: Date.now(),
      onselect,
    });

    contextMenu();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    // The ✕ is there but disabled, with the reason in its tooltip; a click does nothing.
    const decom = page.getByRole("button", { name: m.viewport_decommission_aria() });
    await expect.element(decom).toHaveAttribute("aria-disabled", "true");
    expect(decom.element().getAttribute("aria-description")).toContain(
      m.tooltip_remote_forwarded_body({ machine: "MacBook" }),
    );
    // A native click: Playwright (rightly) refuses to click an aria-disabled control.
    (decom.element() as HTMLElement).click();
    expect(onselect).not.toHaveBeenCalled();
  });

  it("says when its machine is unreachable, with the last known time", async () => {
    const since = new Date(2026, 9, 11, 14, 32).getTime();
    render(UnitRow, {
      session: remote({ connection: { state: "disconnected", since } }),
      selected: false,
      nowMs: since + 60_000,
      onselect: () => {},
    });
    const time = new Date(since).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
    await expect.element(page.getByText(m.remote_disconnected_line({ time }))).toBeInTheDocument();
  });
});

describe("UnitRow in-tool-call operator requests (#4119)", () => {
  const unitEl = (id: string) => document.querySelector(`[data-unit-id="${id}"]`) as HTMLElement;
  const renderRunning = (id: string, hold: HoldReason) =>
    render(UnitRow, {
      session: session({ id, name: `${id} row`, status: "running" }),
      selected: false,
      nowMs: Date.now(),
      onselect: () => {},
      hold,
    });

  const cta = (id: string, label: string) =>
    [...unitEl(id).querySelectorAll<HTMLButtonElement>(".hold-cta")].find(
      (b) => b.textContent?.trim() === label,
    );

  beforeEach(() => {
    vi.mocked(resolveGhPermissionRequest).mockReset().mockResolvedValue(undefined);
  });

  it("a running row awaiting a workflow grant reads blocked: wash + red ! pip, no fuse", () => {
    renderRunning("gh-wait", {
      code: "gh-permission-request",
      params: { permission: "workflows" },
    });
    const row = unitEl("gh-wait");
    expect(row.classList.contains("awaits-operator")).toBe(true);
    expect(row.querySelector(".pip-col .pip.badge"), "red ! alarm pip").not.toBeNull();
    expect(row.querySelector(".u-fuse"), "no working fuse").toBeNull();
  });

  it("a running row awaiting a login reads blocked too, keeping Open browser", async () => {
    renderRunning("login-wait", { code: "login-request", params: { host: "a.example" } });
    const row = unitEl("login-wait");
    expect(row.classList.contains("awaits-operator")).toBe(true);
    expect(row.querySelector(".pip-col .pip.badge")).not.toBeNull();
    await expect
      .element(page.getByRole("button", { name: m.hold_cta_open_browser() }))
      .toBeInTheDocument();
  });

  it("Grant arms on the first click and answers granted on the second", async () => {
    renderRunning("gh-grant", {
      code: "gh-permission-request",
      params: { permission: "workflows" },
    });
    cta("gh-grant", m.gh_request_grant())!.click();
    await vi.waitFor(() => expect(cta("gh-grant", m.hold_cta_gh_grant_arm())).toBeDefined());
    expect(resolveGhPermissionRequest).not.toHaveBeenCalled();
    cta("gh-grant", m.hold_cta_gh_grant_arm())!.click();
    await vi.waitFor(() =>
      expect(resolveGhPermissionRequest).toHaveBeenCalledWith("gh-grant", "granted"),
    );
  });

  it("Deny answers denied on one click", async () => {
    renderRunning("gh-deny", {
      code: "gh-permission-request",
      params: { permission: "workflows" },
    });
    cta("gh-deny", m.gh_request_deny())!.click();
    await vi.waitFor(() =>
      expect(resolveGhPermissionRequest).toHaveBeenCalledWith("gh-deny", "denied"),
    );
  });

  it("the waiting agent stays stoppable from the row menu", async () => {
    renderRunning("gh-stop", {
      code: "gh-permission-request",
      params: { permission: "workflows" },
    });
    page
      .getByRole("button", { name: m.unit_open_aria({ name: "gh-stop row" }) })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
    await expect
      .element(page.getByRole("menuitem", { name: m.cardmenu_stop() }))
      .toBeInTheDocument();
  });
});
