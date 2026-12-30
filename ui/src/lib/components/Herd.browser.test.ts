import { describe, it, expect, vi, afterEach } from "vitest";
import { createRawSnippet } from "svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import Herd from "./Herd.svelte";
import { railOrder } from "./herd-keynav";
import { GROUP_KEY_BY_STAGE } from "./herd-partition";
import { isReworkRunning } from "./rework-running";
import { reviews, planGates } from "#lib/reviews.svelte.js";
import { postMergeSteps } from "#lib/post-merge-steps.svelte.js";
import { machines } from "#lib/machines.svelte.js";
import { herdLayout } from "#lib/herd-layout.svelte.js";
import { expectMinPx } from "#lib/test-support/geometry.js";
import { m } from "#lib/paraglide/messages.js";
import type {
  CompletedEpic,
  DrainStatus,
  Session,
  GitState,
  Epic,
  EpicChild,
  PostMergeSteps,
  ReviewVerdict,
  RemoteInstance,
  InstanceIdentity,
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

const openPr: GitState = {
  kind: "github",
  state: "open",
  number: 42,
  url: "https://github.com/acme/shepherd/pull/42",
  title: "feat: ready thing",
  mergeable: true,
  checks: "success",
  deployConfigured: false,
};

const base = {
  selectedId: null,
  nowMs: 0,
  onselect: () => {},
  onnew: () => {},
  activity: {},
};

function changesReview(sessionId: string): ReviewVerdict {
  return {
    sessionId,
    headSha: "abc",
    decision: "changes_requested",
    summary: "changes",
    body: "body",
    findings: ["fix it"],
    addressRound: 1,
    addressCap: 3,
    finalRoundPending: false,
    finalRoundTimeoutMs: 0,
    updatedAt: 0,
  };
}

describe("Herd scroll containment (#3794)", () => {
  it("contains overscroll on the list so trackpad scroll never chains to the page", async () => {
    render(Herd, { ...base, sessions: [session({ id: "s1" })], git: {} });
    await expect.poll(() => document.querySelector(".units")).not.toBeNull();
    const units = document.querySelector(".units") as HTMLElement;
    expect(getComputedStyle(units).overscrollBehaviorY).toBe("contain");
  });
});

describe("Herd Ready lens", () => {
  it("lists a running session waiting on an operator request, not a plain running one", async () => {
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "ask", name: "asks for grant", status: "running" }),
        session({ id: "run", name: "just working", status: "running" }),
      ],
      git: {},
      filter: "ready",
      operatorRequests: new Set(["ask"]),
    });
    await expect.poll(() => document.querySelector('[data-unit-id="ask"]')).not.toBeNull();
    expect(document.querySelector('[data-unit-id="run"]')).toBeNull();
  });
});

describe("Herd merging group", () => {
  it("renders a Merging group for in-train sessions", async () => {
    const merging = session({
      id: "m1",
      readyToMerge: true,
      mergingSince: Date.now(),
      mergingTrainId: "t",
    });
    render(Herd, {
      ...base,
      sessions: [merging],
      git: {
        m1: {
          kind: "github",
          state: "open",
          checks: "success",
          deployConfigured: false,
        } as GitState,
      },
    });
    await expect.element(page.getByText(/Merging \(1\)/i)).toBeInTheDocument();
  });

  it("orders the section heads ready → merging → merged top→bottom", async () => {
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "rdy", readyToMerge: true }),
        session({
          id: "mrg",
          readyToMerge: true,
          mergingSince: Date.now(),
          mergingTrainId: "t",
        }),
        session({ id: "mgd" }),
      ],
      git: {
        rdy: openPr,
        mrg: { kind: "github", state: "open", checks: "success", deployConfigured: false },
        mgd: { kind: "github", state: "merged", checks: "success", deployConfigured: false },
      },
    });
    // all three heads present
    await expect.element(page.getByText(/Ready to merge \(1\)/i)).toBeInTheDocument();
    await expect.element(page.getByText(/Merging \(1\)/i)).toBeInTheDocument();
    await expect.element(page.getByText(/Merged \(1\)/i)).toBeInTheDocument();
    // compare document positions: ready before merging before merged
    const ready = document.querySelector(".ready-head")!;
    const merging = document.querySelector(".merging-head")!;
    const merged = document.querySelector(".merged-head")!;
    expect(ready.compareDocumentPosition(merging) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(merging.compareDocumentPosition(merged) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("Herd inferred fork handoff groups", () => {
  it("labels anonymous reviewer and merger handoffs as maintainer waits", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "review" }), session({ id: "merge" })],
      git: {
        review: { ...openPr, handoff: "reviewer" },
        merge: { ...openPr, handoff: "merger" },
      },
    });

    await expect.element(page.getByText("Waiting on maintainer review (1)")).toBeInTheDocument();
    await expect.element(page.getByText("Waiting on maintainers to merge (1)")).toBeInTheDocument();
  });

  it("uses a neutral group label when named and anonymous handoffs are mixed", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "named" }), session({ id: "anonymous" })],
      git: {
        named: { ...openPr, handoff: "reviewer", handoffWho: "scoop" },
        anonymous: { ...openPr, handoff: "reviewer" },
      },
    });

    await expect.element(page.getByText("Waiting on review (2)")).toBeInTheDocument();
    await expect.element(page.getByText(/scoop's review/i)).not.toBeInTheDocument();
    await expect.element(page.getByText(/maintainer review/i)).not.toBeInTheDocument();
  });
});

describe("Herd merge-train link", () => {
  it("shows the Merge train link when a ready-to-merge session has an open PR", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "a", readyToMerge: true })],
      git: { a: openPr },
      onmergetrain: () => {},
    });
    await expect.element(page.getByRole("button", { name: "Merge train" })).toBeInTheDocument();
  });

  it("fires onmergetrain when the link is clicked", async () => {
    const onmergetrain = vi.fn();
    render(Herd, {
      ...base,
      sessions: [session({ id: "a", readyToMerge: true })],
      git: { a: openPr },
      onmergetrain,
    });
    await page.getByRole("button", { name: "Merge train" }).click();
    expect(onmergetrain).toHaveBeenCalledOnce();
  });

  it("hides the link when no ready-to-merge session has an open PR", async () => {
    render(Herd, {
      ...base,
      // ready-to-merge but no PR in git → nothing to run
      sessions: [session({ id: "a", readyToMerge: true })],
      git: {},
      onmergetrain: () => {},
    });
    await expect.element(page.getByRole("button", { name: "Merge train" })).not.toBeInTheDocument();
  });

  it("hides the link when onmergetrain is not provided", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "a", readyToMerge: true })],
      git: { a: openPr },
    });
    await expect.element(page.getByRole("button", { name: "Merge train" })).not.toBeInTheDocument();
  });
});

describe("Herd mobile lifecycle accordion", () => {
  afterEach(() => {
    reviews.setReviewing("mobile-review", false);
  });

  it("opens Your turn by default and keeps ungrouped active sessions visible", async () => {
    reviews.setReviewing("mobile-review", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "active", name: "active session", status: "running" }),
        session({ id: "mobile-review", name: "review session" }),
        session({ id: "your-turn", name: "your turn session" }),
      ],
      git: { "your-turn": openPr },
      flow: true,
    });

    const yourTurn = page.getByRole("button", { name: /Your turn \(1\)/i });
    const reviewing = page.getByRole("button", { name: /Reviewing \(1\)/i });
    await expect.element(yourTurn).toHaveAttribute("aria-expanded", "true");
    await expect.element(reviewing).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("active session")).toBeInTheDocument();
    await expect.element(page.getByText("your turn session")).toBeInTheDocument();
    await expect.element(page.getByText("review session")).not.toBeInTheDocument();

    const reviewToggleHeight = (reviewing.element() as HTMLElement).getBoundingClientRect().height;
    expectMinPx(reviewToggleHeight, 44, "review toggle tap-target");
  });

  it("opens only the tapped group and lets a second tap close it", async () => {
    reviews.setReviewing("mobile-review", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "mobile-review", name: "review session" }),
        session({ id: "your-turn", name: "your turn session" }),
      ],
      git: { "your-turn": openPr },
      flow: true,
    });

    const yourTurn = page.getByRole("button", { name: /Your turn \(1\)/i });
    const reviewing = page.getByRole("button", { name: /Reviewing \(1\)/i });
    await reviewing.click();
    await expect.element(reviewing).toHaveAttribute("aria-expanded", "true");
    await expect.element(yourTurn).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("review session")).toBeInTheDocument();
    await expect.element(page.getByText("your turn session")).not.toBeInTheDocument();

    await reviewing.click();
    await expect.element(reviewing).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("review session")).not.toBeInTheDocument();
  });
});

describe("Herd group header actions stay separate from the disclosure toggle", () => {
  const mergedGit: GitState = {
    kind: "github",
    state: "merged",
    checks: "success",
    deployConfigured: false,
  };

  // Both header actions × both layouts. The mobile accordion starts groups closed
  // (default open is "Your turn"); desktop starts every group expanded. Clicking the
  // action must fire ONLY the action — never flip aria-expanded or hit the stage toggle.
  it.each([
    { flow: true, kind: "merge-train", expanded: "false" },
    { flow: false, kind: "merge-train", expanded: "true" },
    { flow: true, kind: "clear-merged", expanded: "false" },
    { flow: false, kind: "clear-merged", expanded: "true" },
  ])("$kind fires without toggling (flow=$flow)", async ({ flow, kind, expanded }) => {
    const action = vi.fn();
    const onstagecollapsetoggle = vi.fn();
    const props: {
      sessions: Session[];
      git: Record<string, GitState>;
      onmergetrain?: () => void;
      onclearmerged?: () => void;
    } =
      kind === "merge-train"
        ? {
            sessions: [session({ id: "ready", name: "ready session", readyToMerge: true })],
            git: { ready: openPr },
            onmergetrain: action,
          }
        : {
            sessions: [session({ id: "mgd", name: "merged session" })],
            git: { mgd: mergedGit },
            onclearmerged: action,
          };
    render(Herd, { ...base, ...props, flow, onstagecollapsetoggle });

    const head = page.getByRole("button", {
      name: kind === "merge-train" ? /Ready to merge \(1\)/i : /Merged \(1\)/i,
    });
    const actionLabel = kind === "merge-train" ? "Merge train" : "Decommission all";
    await expect.element(head).toHaveAttribute("aria-expanded", expanded);
    await page.getByRole("button", { name: actionLabel }).click();
    expect(action).toHaveBeenCalledOnce();
    expect(onstagecollapsetoggle).not.toHaveBeenCalled();
    await expect.element(head).toHaveAttribute("aria-expanded", expanded);
  });
});

describe("Herd desktop lifecycle group collapse", () => {
  afterEach(() => {
    reviews.setReviewing("desk-review", false);
  });

  it("keeps headers non-interactive when no stage toggle handler is wired", async () => {
    reviews.setReviewing("desk-review", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "desk-review", name: "review session" }),
        session({ id: "your-turn", name: "your turn session" }),
      ],
      git: { "your-turn": openPr },
    });

    // no onstagecollapsetoggle → plain text headers (never a no-op disclosure button)
    await expect.element(page.getByText("review session")).toBeInTheDocument();
    await expect.element(page.getByText("your turn session")).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /Your turn \(1\)/i }))
      .not.toBeInTheDocument();
  });

  it("renders per-group disclosures, all expanded by default", async () => {
    reviews.setReviewing("desk-review", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "desk-review", name: "review session" }),
        session({ id: "your-turn", name: "your turn session" }),
      ],
      git: { "your-turn": openPr },
      onstagecollapsetoggle: () => {},
    });

    const yourTurn = page.getByRole("button", { name: /Your turn \(1\)/i });
    const reviewing = page.getByRole("button", { name: /Reviewing \(1\)/i });
    await expect.element(yourTurn).toHaveAttribute("aria-expanded", "true");
    await expect.element(reviewing).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("review session")).toBeInTheDocument();
    await expect.element(page.getByText("your turn session")).toBeInTheDocument();
  });

  it("controlled: collapsedStageKeys hides exactly those rows; the toggle reports the group key", async () => {
    const onstagecollapsetoggle = vi.fn();
    reviews.setReviewing("desk-review", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "desk-review", name: "review session" }),
        session({ id: "your-turn", name: "your turn session" }),
      ],
      git: { "your-turn": openPr },
      collapsedStageKeys: new Set([GROUP_KEY_BY_STAGE.awaitingMerge]),
      onstagecollapsetoggle,
    });

    // independence: the collapsed group hides its rows while the other stays open
    const yourTurn = page.getByRole("button", { name: /Your turn \(1\)/i });
    const reviewing = page.getByRole("button", { name: /Reviewing \(1\)/i });
    await expect.element(yourTurn).toHaveAttribute("aria-expanded", "false");
    await expect.element(reviewing).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("your turn session")).not.toBeInTheDocument();
    await expect.element(page.getByText("review session")).toBeInTheDocument();

    await yourTurn.click();
    expect(onstagecollapsetoggle).toHaveBeenCalledExactlyOnceWith(GROUP_KEY_BY_STAGE.awaitingMerge);
  });

  it("fine-pointer desktop headers stay compact (toggle < 44px)", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "your-turn", name: "your turn session" })],
      git: { "your-turn": openPr },
      onstagecollapsetoggle: () => {},
    });

    const yourTurn = page.getByRole("button", { name: /Your turn \(1\)/i });
    await expect.element(yourTurn).toBeInTheDocument();
    expect((yourTurn.element() as HTMLElement).getBoundingClientRect().height).toBeLessThan(44);
  });

  it("coarse-pointer desktop (touch) keeps ≥44px targets on toggle and header actions", async () => {
    const mergedGit: GitState = {
      kind: "github",
      state: "merged",
      checks: "success",
      deployConfigured: false,
    };
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "ready", name: "ready session", readyToMerge: true }),
        session({ id: "mgd", name: "merged session" }),
      ],
      git: { ready: openPr, mgd: mergedGit },
      touch: true,
      onstagecollapsetoggle: () => {},
      onmergetrain: () => {},
      onclearmerged: () => {},
    });

    for (const name of [/Ready to merge \(1\)/i, "Merge train", "Decommission all"] as const) {
      const el = page.getByRole("button", { name });
      await expect.element(el).toBeInTheDocument();
      expectMinPx(
        (el.element() as HTMLElement).getBoundingClientRect().height,
        44,
        `${name} tap-target`,
      );
    }
  });
});

describe("Herd Ready filter", () => {
  // reviews/planGates are module singletons — clear any state set per test so it
  // doesn't bleed into the next one.
  afterEach(() => {
    reviews.setReviewing("rev", false);
    planGates.applyReviewing("pg", false);
    reviews.setReviewing("rm", false);
    reviews.setReviewing("only", false);
  });

  it("hides a critic-reviewing session under Ready but keeps a plain idle one", async () => {
    reviews.setReviewing("rev", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "rev", name: "reviewing one" }),
        session({ id: "idle", name: "idle one" }),
      ],
      git: {},
    });
    // both visible under All (default)
    await expect.element(page.getByText("reviewing one")).toBeInTheDocument();
    await expect.element(page.getByText("idle one")).toBeInTheDocument();
    await page.getByRole("button", { name: "Ready", exact: true }).click();
    await expect.element(page.getByText("idle one")).toBeInTheDocument();
    await expect.element(page.getByText("reviewing one")).not.toBeInTheDocument();
  });

  it("hides a plan-gate-reviewing session under Ready", async () => {
    planGates.applyReviewing("pg", true);
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "pg", name: "plan gate one" }),
        session({ id: "idle", name: "idle one" }),
      ],
      git: {},
    });
    await page.getByRole("button", { name: "Ready", exact: true }).click();
    await expect.element(page.getByText("idle one")).toBeInTheDocument();
    await expect.element(page.getByText("plan gate one")).not.toBeInTheDocument();
  });

  it("hides a readyToMerge + in-review session under Ready", async () => {
    reviews.setReviewing("rm", true);
    render(Herd, {
      ...base,
      sessions: [session({ id: "rm", name: "ready merging", readyToMerge: true })],
      git: { rm: openPr },
    });
    await page.getByRole("button", { name: "Ready", exact: true }).click();
    await expect.element(page.getByText("ready merging")).not.toBeInTheDocument();
  });

  it("drops the Merge train link when the only ready+open-PR session is in review", async () => {
    reviews.setReviewing("only", true);
    render(Herd, {
      ...base,
      sessions: [session({ id: "only", name: "only one", readyToMerge: true })],
      git: { only: openPr },
      onmergetrain: () => {},
    });
    await expect.element(page.getByRole("button", { name: "Merge train" })).not.toBeInTheDocument();
  });

  it("keeps a plain idle non-review session visible under Ready", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "plain", name: "plain idle" })],
      git: {},
    });
    await page.getByRole("button", { name: "Ready", exact: true }).click();
    await expect.element(page.getByText("plain idle")).toBeInTheDocument();
  });
});

describe("Herd status filter (TopBar tallies)", () => {
  it("short-circuits the local Ready filter: running sessions stay visible", async () => {
    // statusFilter=running + local filter flipped to Ready would yield an empty
    // list if the ready branch still ran (it drops running sessions) — the
    // status filter must short-circuit it entirely.
    const onstatusfilter = vi.fn();
    render(Herd, {
      ...base,
      sessions: [session({ id: "r", name: "busy one", status: "running" })],
      git: {},
      statusFilter: "running" as const,
      onstatusfilter,
    });
    await page.getByRole("button", { name: "Ready", exact: true }).click();
    // the click also asks the parent to clear the status filter (one filter at a time)
    expect(onstatusfilter).toHaveBeenCalledWith(null);
    // prop is still set (parent not wired in this render) → short-circuit keeps the row
    await expect.element(page.getByText("busy one")).toBeInTheDocument();
  });

  it("shows the active status as a chip; clicking it clears the filter", async () => {
    const onstatusfilter = vi.fn();
    render(Herd, {
      ...base,
      sessions: [session({ id: "r", name: "busy one", status: "running" })],
      git: {},
      statusFilter: "running" as const,
      onstatusfilter,
    });
    // accessible name = aria-label (status + clear action), not the visible "Busy ✕"
    const chip = page.getByRole("button", { name: "Busy filter active; show all sessions" });
    await expect.element(chip).toBeInTheDocument();
    await expect.element(chip).toHaveAttribute("aria-pressed", "true");
    await chip.click();
    expect(onstatusfilter).toHaveBeenCalledWith(null);
  });

  it("empty status result shows the status-named note, not the EmptyHerd nudge", async () => {
    // page-level filtering means an empty status result arrives as sessions=[] —
    // it must outrank the first-run EmptyHerd branch.
    render(Herd, {
      ...base,
      sessions: [],
      git: {},
      statusFilter: "idle" as const,
      onstatusfilter: () => {},
    });
    await expect.element(page.getByText("No Idle sessions right now.")).toBeInTheDocument();
    await expect.element(page.getByText("Mission control, no units")).not.toBeInTheDocument();
  });

  it("combined repo + status empty names both filters", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      git: {},
      filteredRepo: "shepherd",
      statusFilter: "blocked" as const,
      onstatusfilter: () => {},
    });
    await expect.element(page.getByText("No Blocked sessions for shepherd.")).toBeInTheDocument();
  });
});

describe("Herd Group: Stage | Repo (#4228)", () => {
  const LAYOUT_KEY = "shepherd:herd-layout";
  const COLLAPSED_KEY = "shepherd:herd-repo-collapsed";
  function reset() {
    localStorage.removeItem(LAYOUT_KEY);
    localStorage.removeItem(COLLAPSED_KEY);
    herdLayout.load();
  }
  afterEach(reset);

  // zeta first in input order, so the alphabetical section order is the layout's, not the input's
  const sessions = [
    session({ id: "z", name: "zeta busy", status: "running", repoPath: "/w/zeta" }),
    session({ id: "a", name: "alpha green", repoPath: "/w/alpha" }),
    session({ id: "a2", name: "alpha busy", status: "running", repoPath: "/w/alpha" }),
  ];
  const repoProps = { ...base, sessions, git: { a: openPr } };
  const seg = (name: string) =>
    page.getByRole("group", { name: "Group sessions by" }).getByRole("button", { name });
  const heads = () =>
    [...document.querySelectorAll(".repo-head .name")].map((el) => el.textContent);
  const mergeCount = (repo: string) =>
    page.getByRole("button", { name: `Merge 1 in ${repo}; show only these sessions` });

  it("Stage is the default; picking Repo groups by repo and persists the choice", async () => {
    reset();
    render(Herd, repoProps);
    await expect.element(seg("Stage")).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("3 sessions · 2 repos")).toBeInTheDocument();
    expect(heads()).toEqual([]);
    await seg("Repo").click();
    await expect.element(seg("Repo")).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem(LAYOUT_KEY)).toBe("repo");
    expect(heads()).toEqual(["alpha", "zeta"]);
    // stage order within a repo: the working row above the green PR
    const rows = [...document.querySelectorAll(".unit")].map((el) => el.textContent ?? "");
    expect(rows.findIndex((t) => t.includes("alpha busy"))).toBeLessThan(
      rows.findIndex((t) => t.includes("alpha green")),
    );
  });

  it("a stored Repo layout renders repo sections on load", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    render(Herd, repoProps);
    await expect.element(seg("Repo")).toHaveAttribute("aria-pressed", "true");
    expect(heads()).toEqual(["alpha", "zeta"]);
  });

  it("the switch shows only on the session-list lenses", async () => {
    reset();
    render(Herd, { ...repoProps, filter: "done" as const });
    await expect
      .element(page.getByRole("group", { name: "Group sessions by" }))
      .not.toBeInTheDocument();
  });

  it("a heading count sets the global status filter; pressed, it clears it", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    const onstatusfilter = vi.fn();
    render(Herd, { ...repoProps, onstatusfilter });
    // zero counts render nothing: zeta has no Merge session
    await expect.element(mergeCount("alpha")).toHaveAttribute("aria-pressed", "false");
    await expect.element(mergeCount("zeta")).not.toBeInTheDocument();
    await mergeCount("alpha").click();
    expect(onstatusfilter).toHaveBeenLastCalledWith("merge");
  });

  it("under the status filter the pressed count is outlined and clears it", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    const onstatusfilter = vi.fn();
    // the page filters the list: only the Merge session arrives
    render(Herd, {
      ...repoProps,
      sessions: [sessions[1]!],
      statusFilter: "merge" as const,
      onstatusfilter,
    });
    await expect.element(mergeCount("alpha")).toHaveAttribute("aria-pressed", "true");
    expect(heads()).toEqual(["alpha"]);
    await mergeCount("alpha").click();
    expect(onstatusfilter).toHaveBeenLastCalledWith(null);
  });

  it("collapsing a repo hides its rows, keeps its counts and persists", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    render(Herd, repoProps);
    const toggle = page.getByRole("button", { name: /^.?\s*alpha/ });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("alpha green")).not.toBeInTheDocument();
    await expect.element(mergeCount("alpha")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]")).toEqual(["/w/alpha"]);
    await expect.element(page.getByText("zeta busy")).toBeInTheDocument();
  });

  it("names a Merge row's stage on the row in the Repo layout only", async () => {
    reset();
    render(Herd, repoProps);
    const tag = () => document.querySelector(".stage-tag");
    expect(tag()).toBeNull();
    await seg("Repo").click();
    await expect.poll(() => tag()?.textContent?.trim()).toBe("Merge");
  });

  it("keeps the Merge train and clear-merged bulk actions, gated as in the Stage layout", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    const mergedGit: GitState = { ...openPr, state: "merged" };
    const onmergetrain = vi.fn();
    const onclearmerged = vi.fn();
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "rdy", name: "ready one", readyToMerge: true, repoPath: "/w/alpha" }),
        session({ id: "mgd", name: "merged one", repoPath: "/w/zeta" }),
      ],
      git: { rdy: openPr, mgd: mergedGit },
      onmergetrain,
      onclearmerged,
    });
    expect(heads()).toEqual(["alpha", "zeta"]);
    await page.getByRole("button", { name: "Merge train" }).click();
    expect(onmergetrain).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: "Decommission all" }).click();
    expect(onclearmerged).toHaveBeenCalledOnce();
  });

  it("drops the bulk actions when nothing would run", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    render(Herd, { ...repoProps, onmergetrain: () => {}, onclearmerged: () => {} });
    expect(heads()).toEqual(["alpha", "zeta"]);
    expect(document.querySelector(".repo-actions")).toBeNull();
  });

  // #4235: a repo whose only session is an epic child lists it in the (collapsed) epic group above
  describe("rows in groups above", () => {
    const child: EpicChild = {
      number: 11,
      title: "child 11",
      url: "",
      order: 11,
      body: "",
      blockedBy: [],
      state: "running",
      sessionId: null,
      prNumber: null,
      issueClosed: false,
      claimed: false,
    };
    const epics: Record<string, Epic> = {
      "/w/zeta#100": {
        repoPath: "/w/zeta",
        parentIssueNumber: 100,
        parentTitle: "Zeta epic",
        source: "native",
        children: [child],
        warnings: [],
        run: { repoPath: "/w/zeta", parentIssueNumber: 100, mode: "auto", status: "running" },
      },
    };
    const aboveProps = {
      ...base,
      sessions: [
        session({ id: "a", name: "alpha green", repoPath: "/w/alpha" }),
        session({ id: "zc", name: "zeta merged child", repoPath: "/w/zeta", issueNumber: 11 }),
      ],
      git: { a: openPr, zc: { ...openPr, state: "merged" as const } },
      epics,
      activeEpicKeys: new Set(["/w/zeta#100"]),
      onclearmerged: () => {},
    };
    const jump = () => page.getByRole("button", { name: /sessions of zeta in groups above/ });

    it("counts the epic member, and the note jumps to it", async () => {
      localStorage.setItem(LAYOUT_KEY, "repo");
      herdLayout.load();
      const onrevealsession = vi.fn();
      render(Herd, { ...aboveProps, onrevealsession });
      expect(heads()).toEqual(["alpha", "zeta"]);
      // the row really is in the epic group above
      await expect.element(page.getByText("Zeta epic")).toBeInTheDocument();
      await expect.element(page.getByText("zeta merged child")).toBeInTheDocument();
      await expect.element(jump()).toHaveTextContent("1 in groups above");
      // alpha has no member above: no note
      expect(document.querySelectorAll(".repo-head .above")).toHaveLength(1);
      await jump().click();
      expect(onrevealsession).toHaveBeenCalledWith("zc");
    });

    it("without the reveal callback the note stays plain text", async () => {
      localStorage.setItem(LAYOUT_KEY, "repo");
      herdLayout.load();
      render(Herd, aboveProps);
      await expect.element(page.getByText("1 in groups above")).toBeInTheDocument();
      await expect.element(jump()).not.toBeInTheDocument();
    });

    it("labels the global bulk-action row as covering every repo", async () => {
      localStorage.setItem(LAYOUT_KEY, "repo");
      herdLayout.load();
      render(Herd, aboveProps);
      await expect
        .element(page.getByRole("button", { name: "Decommission all" }))
        .toBeInTheDocument();
      expect(document.querySelector(".repo-actions .scope")?.textContent).toBe("All repos");
    });
  });

  it("touch keeps ≥44px count targets", async () => {
    localStorage.setItem(LAYOUT_KEY, "repo");
    herdLayout.load();
    render(Herd, { ...repoProps, touch: true });
    const count = mergeCount("alpha");
    await expect.element(count).toBeInTheDocument();
    const box = (count.element() as HTMLElement).getBoundingClientRect();
    expectMinPx(box.height, 44, "count height");
    expectMinPx(box.width, 44, "count width");
  });
});

describe("Herd origin filter (#3999)", () => {
  const counts = (scheduled: number, drain: number, manual: number) => ({
    scheduled,
    drain,
    manual,
  });
  const originBar = () => document.querySelector(".origin-bar");

  it("stays hidden while every listed session is manual", async () => {
    render(Herd, {
      ...base,
      flow: true,
      originBarRevealed: true,
      sessions: [session({ id: "m", name: "manual one" })],
      git: {},
      originCounts: counts(0, 0, 1),
      onoriginfilter: () => {},
    });
    await expect.element(page.getByText("manual one")).toBeInTheDocument();
    expect(originBar()).toBeNull();
  });

  it("desktop keeps no chip row — the top bar's HERD popover carries the filter", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "s", name: "nightly", scheduleId: "x" })],
      git: {},
      originFilter: "scheduled" as const,
      originCounts: counts(1, 2, 3),
      onoriginfilter: () => {},
    });
    await expect.element(page.getByText("nightly")).toBeInTheDocument();
    expect(originBar()).toBeNull();
  });

  it("shows counts once a scheduled session exists; a chip picks it", async () => {
    const onoriginfilter = vi.fn();
    render(Herd, {
      ...base,
      flow: true,
      originBarRevealed: true,
      sessions: [session({ id: "s", name: "nightly", scheduleId: "x" })],
      git: {},
      originCounts: counts(1, 2, 3),
      onoriginfilter,
    });
    const group = page.getByRole("group", { name: "Origin" });
    await expect.element(group).toBeInTheDocument();
    const chips = [...originBar()!.querySelectorAll("button")].map((b) =>
      b.textContent!.replace(/\s+/g, " ").trim(),
    );
    expect(chips).toEqual(["All origins 6", "Scheduled 1", "Auto-drain 2", "Manual 3"]);
    await group.getByRole("button", { name: /Scheduled/ }).click();
    expect(onoriginfilter).toHaveBeenLastCalledWith("scheduled");
  });

  it("stays visible with zero non-manual sessions while the filter is on", async () => {
    const onoriginfilter = vi.fn();
    render(Herd, {
      ...base,
      flow: true,
      sessions: [],
      git: {},
      originFilter: "drain" as const,
      originCounts: counts(0, 0, 2),
      onoriginfilter,
    });
    const picked = page.getByRole("group", { name: "Origin" }).getByRole("button", {
      name: /Auto-drain/,
    });
    await expect.element(picked).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("No Auto-drain sessions right now.")).toBeInTheDocument();
    await expect.element(page.getByText("Mission control, no units")).not.toBeInTheDocument();
    // re-picking the active chip clears the filter
    await picked.click();
    expect(onoriginfilter).toHaveBeenLastCalledWith(null);
  });

  it("names the other filters when they are active too", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      git: {},
      filteredRepo: "shepherd",
      originFilter: "scheduled" as const,
      originCounts: counts(0, 0, 0),
      onoriginfilter: () => {},
    });
    await expect
      .element(page.getByText("No Scheduled sessions match the active filters."))
      .toBeInTheDocument();
  });

  it("is absent on lenses that list no sessions", async () => {
    await render(Herd, {
      ...base,
      flow: true,
      originBarRevealed: true,
      sessions: [session({ id: "s", name: "nightly", scheduleId: "x" })],
      git: {},
      filter: "owed" as const,
      originCounts: counts(1, 0, 0),
      onoriginfilter: () => {},
    });
    expect(originBar()).toBeNull();
  });

  describe("phone flow", () => {
    const flowProps = {
      ...base,
      sessions: [session({ id: "d", name: "drained" })],
      git: {},
      flow: true,
      originCounts: counts(0, 1, 0),
      onoriginfilter: () => {},
    };

    it("hides the bar until a pull reveals it", async () => {
      render(Herd, flowProps);
      await expect.element(page.getByText("drained")).toBeInTheDocument();
      expect(originBar()).toBeNull();
    });

    it("shows the bar once revealed", async () => {
      render(Herd, { ...flowProps, originBarRevealed: true });
      await expect.element(page.getByRole("group", { name: "Origin" })).toBeInTheDocument();
    });

    it("slides the bar in when a pull reveals it", async () => {
      const { rerender } = await render(Herd, flowProps);
      await expect.element(page.getByText("drained")).toBeInTheDocument();
      await rerender({ originBarRevealed: true });
      await expect.element(page.getByRole("group", { name: "Origin" })).toBeInTheDocument();
      expect(originBar()!.getAnimations().length).toBeGreaterThan(0);
    });

    it("keeps the bar while an origin filter is on", async () => {
      render(Herd, { ...flowProps, originFilter: "drain" as const });
      await expect.element(page.getByRole("group", { name: "Origin" })).toBeInTheDocument();
    });
  });
});

describe("Herd Done filter", () => {
  it("clicking DONE clears any status filter (one filter at a time)", async () => {
    const onstatusfilter = vi.fn();
    render(Herd, {
      ...base,
      sessions: [session({ id: "live", name: "live one" })],
      git: {},
      onstatusfilter,
    });
    await page.getByRole("button", { name: "Done", exact: true }).click();
    expect(onstatusfilter).toHaveBeenCalledWith(null);
  });

  it("done mode lists the doneList rows (not the live sessions) and fires ondoneselect", async () => {
    const ondoneselect = vi.fn();
    render(Herd, {
      ...base,
      // live session must NOT appear under the done lens
      sessions: [session({ id: "live", name: "live one" })],
      git: {},
      filter: "done" as const,
      doneList: [
        session({ id: "d1", desig: "TASK-77", name: "archived one", repoPath: "/repo/shepherd" }),
      ],
      ondoneselect,
    });
    await expect.element(page.getByText("TASK-77")).toBeInTheDocument();
    // repo basename rendered
    await expect.element(page.getByText("shepherd")).toBeInTheDocument();
    // live session hidden in done mode
    expect(page.getByText("live one").elements().length, "live row hidden under done").toBe(0);
    await page.getByText("TASK-77").click();
    expect(ondoneselect).toHaveBeenCalledWith("d1");
  });

  it("empty done list shows the done empty-state note", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      git: {},
      filter: "done" as const,
      doneList: [],
    });
    await expect.element(page.getByText("No finished sessions yet.")).toBeInTheDocument();
  });
});

describe("Herd owed lens respects the repo filter (#owed)", () => {
  const owedRecord = (sessionId: string, desig: string, repoPath: string): PostMergeSteps => ({
    sessionId,
    desig,
    repoPath,
    prNumber: 1,
    prTitle: "t",
    steps: [{ id: "ms1", text: "do it", postMerge: false, doneAt: null }],
    trackingIssueUrl: null,
    trackingIssueNumber: null,
    createdAt: 0,
    updatedAt: 0,
    clearedAt: null,
  });

  afterEach(() => {
    postMergeSteps.records = [];
  });

  it("scopes the panel list AND the lens-strip badge count to repoFilter (real Herd→panel wiring)", async () => {
    postMergeSteps.records = [
      owedRecord("s1", "TASK-IN", "/repo/shepherd"),
      owedRecord("s2", "TASK-OUT", "/repo/other"),
      owedRecord("s3", "TASK-IN2", "/repo/shepherd"),
    ];
    const screen = await render(Herd, {
      ...base,
      sessions: [],
      git: {},
      filter: "owed" as const,
      repoFilter: new Set(["/repo/shepherd"]),
    });
    // panel list: only the active repo's records render
    await expect.element(page.getByText("TASK-IN", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("TASK-IN2", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("TASK-OUT", { exact: true })).not.toBeInTheDocument();
    // badge count reflects the filtered set (2 of the 3 records), proving Herd's owedCount is scoped
    await expect
      .poll(() => screen.container.querySelector(".owed-badge")?.textContent?.trim())
      .toBe("2");
  });

  it("unfiltered (empty repoFilter) lists every record and the badge shows the total", async () => {
    postMergeSteps.records = [
      owedRecord("s1", "TASK-IN", "/repo/shepherd"),
      owedRecord("s2", "TASK-OUT", "/repo/other"),
    ];
    const screen = await render(Herd, {
      ...base,
      sessions: [],
      git: {},
      filter: "owed" as const,
      repoFilter: new Set<string>(),
    });
    await expect.element(page.getByText("TASK-IN")).toBeInTheDocument();
    await expect.element(page.getByText("TASK-OUT")).toBeInTheDocument();
    await expect
      .poll(() => screen.container.querySelector(".owed-badge")?.textContent?.trim())
      .toBe("2");
  });
});

describe("Herd epic grouping", () => {
  const epicChild = (number: number): EpicChild => ({
    number,
    title: `child ${number}`,
    url: "",
    order: number,
    body: "",
    blockedBy: [],
    state: "running",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
  });

  const epic = (children: EpicChild[]): Epic => ({
    repoPath: "/repo/a",
    parentIssueNumber: 100,
    parentTitle: "Big epic",
    source: "native",
    children,
    warnings: [],
    run: { repoPath: "/repo/a", parentIssueNumber: 100, mode: "auto", status: "running" },
  });

  const epics = { "/repo/a#100": epic([epicChild(11), epicChild(12)]) };
  const activeEpicKeys = new Set(["/repo/a#100"]);

  it("renders an epic group header with its children, and non-epic sessions stay in lifecycle sections", async () => {
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "g1", name: "grouped one", issueNumber: 11 }),
        session({ id: "g2", name: "grouped two", issueNumber: 12 }),
        session({ id: "n1", name: "plain non-epic", issueNumber: 999 }),
      ],
      git: {},
      epics,
      activeEpicKeys,
    });
    // group header present
    await expect.element(page.getByText("Big epic")).toBeInTheDocument();
    // children render inside the epic group
    const rail = document.querySelector(".epic-children")!;
    expect(rail.textContent).toContain("grouped one");
    expect(rail.textContent).toContain("grouped two");
    // the non-epic session renders, but NOT inside the epic group
    await expect.element(page.getByText("plain non-epic")).toBeInTheDocument();
    expect(rail.textContent).not.toContain("plain non-epic");
  });

  it("epic children nest by indent, not a rail", async () => {
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "g1", name: "grouped one", issueNumber: 11 }),
        session({ id: "n1", name: "plain non-epic", issueNumber: 999 }),
      ],
      git: {},
      epics,
      activeEpicKeys,
    });
    await expect.element(page.getByText("grouped one")).toBeInTheDocument();
    const group = document.querySelector(".epic-children") as HTMLElement;
    expect(getComputedStyle(group).borderLeftWidth).toBe("0px");
    const pad = (id: string) =>
      parseFloat(getComputedStyle(document.querySelector(`[data-unit-id="${id}"]`)!).paddingLeft);
    expect(pad("g1")).toBeGreaterThan(pad("n1"));
    // a headless group's first row keeps its ledger hairline (nothing else divides it)
    const g1 = document.querySelector('[data-unit-id="g1"]')!;
    expect(getComputedStyle(g1).borderTopColor).not.toBe("rgba(0, 0, 0, 0)");
  });

  it("collapse hides children but keeps the header + cue chips; toggle fires with the group key", async () => {
    const oncollapsetoggle = vi.fn();
    render(Herd, {
      ...base,
      // an open+failed-CI child gives the group a cue chip
      sessions: [session({ id: "g1", name: "grouped one", issueNumber: 11 })],
      git: {
        g1: {
          kind: "github",
          state: "open",
          checks: "failure",
          deployConfigured: false,
        } as GitState,
      },
      epics,
      activeEpicKeys,
      collapsedKeys: new Set(["/repo/a#100"]),
      oncollapsetoggle,
    });
    // header still rendered
    await expect.element(page.getByText("Big epic")).toBeInTheDocument();
    // cue chip (ci-failed) survives collapse
    expect(document.querySelector(".cue-ci")).not.toBeNull();
    // children hidden
    expect(document.querySelector(".epic-children")).toBeNull();
    await expect.element(page.getByText("grouped one")).not.toBeInTheDocument();
    // toggling the header calls back with the group key
    const toggle = document.querySelector(".epic-toggle") as HTMLButtonElement;
    toggle.click();
    expect(oncollapsetoggle).toHaveBeenCalledWith("/repo/a#100");
  });

  it("reports the rendered epic group order after experiment grouping removes raw earlier epics", async () => {
    const onrenderedepicgroups = vi.fn();
    const renderedEpics = {
      "/repo/a#100": epic([epicChild(11), epicChild(12)]),
      "/repo/a#200": {
        ...epic([epicChild(21)]),
        parentIssueNumber: 200,
        parentTitle: "Later epic",
        run: { repoPath: "/repo/a", parentIssueNumber: 200, mode: "auto", status: "running" },
      } satisfies Epic,
    };
    render(Herd, {
      ...base,
      sessions: [
        session({
          id: "a1",
          name: "experiment original",
          issueNumber: 11,
          experimentId: "exp",
          experimentRole: "variant",
          createdAt: 1,
        }),
        session({
          id: "a2",
          name: "experiment variant",
          issueNumber: 12,
          experimentId: "exp",
          experimentRole: "variant",
          createdAt: 2,
        }),
        session({ id: "b1", name: "rendered epic child", issueNumber: 21 }),
      ],
      git: {},
      epics: renderedEpics,
      activeEpicKeys: new Set(["/repo/a#100", "/repo/a#200"]),
      onrenderedepicgroups,
    });

    await expect.element(page.getByText("Later epic")).toBeInTheDocument();
    await expect.poll(() => onrenderedepicgroups.mock.calls.at(-1)?.[0]).toEqual(["/repo/a#200"]);
    expect(document.body.textContent).not.toContain("Big epic");
  });

  it("keeps the merge-train action when the only ready PR session is an epic child", async () => {
    render(Herd, {
      ...base,
      // ready-to-merge + open PR, but it's an epic child → grouped, not in rest
      sessions: [session({ id: "g1", name: "grouped ready", issueNumber: 11, readyToMerge: true })],
      git: { g1: openPr },
      epics,
      activeEpicKeys,
      onmergetrain: () => {},
    });
    await expect.element(page.getByRole("button", { name: "Merge train" })).toBeInTheDocument();
    // the ready head renders for the action, annotated with the grouped count
    await expect.element(page.getByText("1 in epics above")).toBeInTheDocument();
  });

  it("keeps clear-merged when the only merged row is an epic child", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "g1", name: "grouped merged", issueNumber: 11 })],
      git: {
        g1: {
          kind: "github",
          state: "merged",
          checks: "success",
          deployConfigured: false,
        } as GitState,
      },
      epics,
      activeEpicKeys,
      onclearmerged: () => {},
    });
    await expect
      .element(page.getByRole("button", { name: "Decommission all" }))
      .toBeInTheDocument();
    await expect.element(page.getByText("1 in epics above")).toBeInTheDocument();
  });

  it("shows a split count when ready rows are both local and grouped", async () => {
    render(Herd, {
      ...base,
      sessions: [
        session({ id: "g1", name: "grouped ready", issueNumber: 11, readyToMerge: true }),
        session({ id: "n1", name: "loose ready", issueNumber: 999, readyToMerge: true }),
      ],
      git: { g1: openPr, n1: openPr },
      epics,
      activeEpicKeys,
      onmergetrain: () => {},
    });
    // local count fragment + the grouped annotation both present
    await expect.element(page.getByText("Ready to merge (1)")).toBeInTheDocument();
    await expect.element(page.getByText("1 in epics above")).toBeInTheDocument();
  });
});

describe("Herd session-less epic groups (#3814)", () => {
  const child = (number: number, over: Partial<EpicChild> = {}): EpicChild => ({
    number,
    title: `child ${number}`,
    url: "",
    order: number,
    body: "",
    blockedBy: [],
    state: "merged",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
    ...over,
  });
  const epicOf = (
    parent: number,
    children: EpicChild[],
    status: Epic["run"]["status"] = "running",
    repoPath = "/repo/a",
  ): Epic => ({
    repoPath,
    parentIssueNumber: parent,
    parentTitle: `Epic ${parent}`,
    source: "native",
    children,
    warnings: [],
    run: { repoPath, parentIssueNumber: parent, mode: "auto", status },
  });
  // #3451 as observed: 8/10 merged, #3449 claimed with no session or PR, #3450 waits on it.
  const observed = epicOf(3451, [
    ...[3441, 3442, 3443, 3444, 3445, 3446, 3447, 3448].map((n) => child(n)),
    child(3449, { state: "in-review", claimed: true }),
    child(3450, { state: "blocked", blockedBy: [3449] }),
  ]);
  const drain: Record<string, DrainStatus> = {
    "/repo/a": {
      repoPath: "/repo/a",
      enabled: true,
      paused: false,
      reason: "empty",
      detail: null,
      queued: 0,
      inFlight: 0,
      max: 2,
      epicParent: 3451,
    },
  };
  const key = "/repo/a#3451";
  const loose = session({ id: "n1", name: "unrelated task", issueNumber: 999 });

  const reviewChild = (number: number, pr: number, open: boolean) =>
    child(number, {
      state: "in-review",
      claimed: true,
      retiredPrNumber: pr,
      ...(open && { archivedReview: { number: pr, url: `https://github.com/o/r/pull/${pr}` } }),
    });

  it("updates archived review links beside the live child when a PR closes", async () => {
    const snapshot = (open: boolean) => ({
      [key]: epicOf(3451, [
        reviewChild(231, 254, open),
        reviewChild(233, 253, true),
        child(246, { state: "running" }),
      ]),
    });
    const screen = await render(Herd, {
      ...base,
      sessions: [session({ id: "live", name: "live issue", issueNumber: 246 })],
      git: {},
      epics: snapshot(true),
      activeEpicKeys: new Set([key]),
    });
    const review = (pr: number) => page.getByRole("link", { name: `PR #${pr}`, exact: true });
    await expect.element(review(254)).toHaveAttribute("href", "https://github.com/o/r/pull/254");
    await expect.element(review(253)).toHaveAttribute("href", "https://github.com/o/r/pull/253");
    expect(document.querySelectorAll(".epic-children [data-unit-id]")).toHaveLength(1);
    expect(document.querySelectorAll(".archived-review")).toHaveLength(2);
    await expect
      .element(page.getByText(m.herd_group_summary({ sessions: 1, repos: 1 })))
      .toBeInTheDocument();
    expect(document.querySelector(".cue-no-agent")).toBeNull();
    expect(document.querySelector(".archived-review")?.textContent).toContain("#231");
    await screen.rerender({ epics: snapshot(false) });
    await expect.element(review(254)).not.toBeInTheDocument();
    await expect.element(review(253)).toBeInTheDocument();
    await expect.element(page.getByText("child 233", { exact: true })).toBeInTheDocument();
    await screen.rerender({ collapsedKeys: new Set([key]) });
    await expect.element(review(253)).not.toBeInTheDocument();
    await screen.rerender({ collapsedKeys: new Set(), originFilter: "scheduled" });
    await expect.element(review(253)).not.toBeInTheDocument();
    await screen.rerender({ originFilter: null, filter: "ready" });
    await expect.element(review(253)).not.toBeInTheDocument();
    await screen.rerender({ filter: "all", statusFilter: "running" });
    await expect.element(review(253)).not.toBeInTheDocument();
    await screen.rerender({ statusFilter: null });
    await expect.element(review(253)).toBeInTheDocument();
  });

  it("shows each confirmed sessionless review once and treats a historical PR as unconfirmed", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [],
      git: {},
      epics: { [key]: epicOf(3451, [reviewChild(231, 254, false), reviewChild(233, 253, true)]) },
      activeEpicKeys: new Set([key]),
    });
    const link = page.getByRole("link", { name: "PR #253", exact: true });
    await expect.element(link).toBeInTheDocument();
    expect(document.querySelector(".cue-no-agent")).not.toBeNull();
    const note = document.querySelector(".epic-sessionless")!;
    expect(note.textContent).toContain(m.epic_sessionless_claimed_unknown({ number: 231 }));
    expect(note.textContent).not.toContain("253");
    expect(note.textContent).not.toContain("254");
    await screen.rerender({ epics: { [key]: epicOf(3451, [reviewChild(233, 253, false)]) } });
    await expect.element(link).not.toBeInTheDocument();
    expect(note.textContent).toContain(m.epic_sessionless_claimed_unknown({ number: 233 }));
    expect(note.textContent).not.toContain("253");
  });

  it("matches live successors before the machine filter, including remotely dispatched children", async () => {
    const host = { instanceId: "m1", name: "studio", platform: "darwin" };
    const children = [
      reviewChild(11, 51, true),
      { ...reviewChild(12, 52, true), elsewhere: { host, sessionId: "sent", prNumber: null } },
      reviewChild(13, 53, true),
    ];
    const screen = await render(Herd, {
      ...base,
      sessions: [session({ id: "local", issueNumber: 11 })],
      remoteSessions: [session({ id: "sent", repoPath: "/remote", issueNumber: 13, host })],
      git: {},
      epics: { [key]: epicOf(3451, children) },
      activeEpicKeys: new Set([key]),
      machineFilter: "local",
    });
    const link = (n: number) => page.getByRole("link", { name: `PR #${n}`, exact: true });
    await expect.element(link(53)).toBeInTheDocument();
    await expect.element(link(51)).not.toBeInTheDocument();
    await expect.element(link(52)).not.toBeInTheDocument();
    await screen.rerender({ machineFilter: host.instanceId });
    await expect.element(page.getByText("Epic 3451")).toBeInTheDocument();
    await expect.element(link(53)).not.toBeInTheDocument();
    await screen.rerender({ repoFilter: new Set(["/different"]), machineFilter: "all" });
    await expect.element(link(53)).not.toBeInTheDocument();
  });

  it("shows a running epic without child sessions: status, honest reason, details access", async () => {
    const onepic = vi.fn();
    render(Herd, {
      ...base,
      sessions: [loose],
      git: {},
      epics: { [key]: observed },
      activeEpicKeys: new Set([key]),
      drain,
      onepic,
    });
    await expect.element(page.getByText("Epic 3451")).toBeInTheDocument();
    const body = document.querySelector(".epic-sessionless")!;
    expect(body.textContent).toContain(m.epic_sessionless_running());
    expect(body.textContent).toContain(m.epic_sessionless_claimed_unknown({ number: 3449 }));
    expect(body.textContent).toContain(
      m.epic_sessionless_waits_on({ number: 3450, blockers: "#3449" }),
    );
    expect(body.textContent).not.toContain(m.epic_state_in_review());
    expect(document.querySelector(".cue-no-agent")).not.toBeNull();
    // the unrelated session stays in the lifecycle list
    await expect.element(page.getByText("unrelated task")).toBeInTheDocument();
    await page.getByRole("button", { name: m.epic_sessionless_open() }).click();
    expect(onepic).toHaveBeenCalledWith("/repo/a", 3451);
  });

  it("renders a child the drain sent to another machine inside the epic group", async () => {
    const mac = { instanceId: "m1", name: "macbook", platform: "macos" };
    const sent = epicOf(3451, [
      ...[3441, 3442, 3443, 3444, 3445, 3446, 3447, 3448, 3449].map((n) => child(n)),
      child(3450, {
        state: "running",
        claimed: true,
        elsewhere: { host: mac, sessionId: "r3450", prNumber: null },
      }),
    ]);
    render(Herd, {
      ...base,
      sessions: [loose],
      remoteSessions: [
        session({
          id: "r3450",
          name: "repo-einstellungen-3450",
          issueNumber: 3450,
          repoPath: "/Users/x/shepherd",
          host: mac,
          connection: { state: "connected" as const, since: 0 },
        }),
      ],
      git: {},
      epics: { [key]: sent },
      activeEpicKeys: new Set([key]),
      drain,
    });
    await expect.element(page.getByText("Epic 3451")).toBeInTheDocument();
    await expect.element(page.getByText("repo-einstellungen-3450")).toBeInTheDocument();
    expect(document.querySelector('.epic-children [data-unit-id="r3450"]')).not.toBeNull();
    expect(document.querySelector(".epic-sessionless")).toBeNull();
    expect(document.querySelector(".cue-no-agent")).toBeNull();
    // the unrelated session stays in the lifecycle list
    expect(document.querySelector('.epic-children [data-unit-id="n1"]')).toBeNull();
  });

  it("shows a paused epic as paused", async () => {
    const paused = { ...observed, run: { ...observed.run, status: "paused" as const } };
    render(Herd, {
      ...base,
      sessions: [loose],
      git: {},
      epics: { [key]: paused },
      activeEpicKeys: new Set([key]),
      drain,
    });
    await expect.element(page.getByText(m.epic_sessionless_paused())).toBeInTheDocument();
    await expect.element(page.getByText(m.epic_sessionless_reason_paused())).toBeInTheDocument();
  });

  it("is hidden in the ready lens, under a status filter and on another machine", async () => {
    const props = {
      ...base,
      sessions: [loose],
      git: {},
      epics: { [key]: observed },
      activeEpicKeys: new Set([key]),
      drain,
    };
    const ready = await render(Herd, { ...props, filter: "ready" as const });
    await expect.element(page.getByText("unrelated task")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Epic 3451");
    await ready.unmount();

    const status = await render(Herd, { ...props, statusFilter: "idle" as const });
    await expect.element(page.getByText("unrelated task")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Epic 3451");
    await status.unmount();

    render(Herd, { ...props, machineFilter: "inst-other" });
    await expect.poll(() => document.querySelector(".units")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Epic 3451");
  });

  it("follows the repo filter", async () => {
    const other = epicOf(7, [child(8, { state: "ready" })], "running", "/repo/b");
    render(Herd, {
      ...base,
      sessions: [session({ id: "b1", name: "repo b task", repoPath: "/repo/b" })],
      git: {},
      epics: { [key]: observed, "/repo/b#7": other },
      activeEpicKeys: new Set([key, "/repo/b#7"]),
      drain,
      repoFilter: new Set(["/repo/b"]),
      filteredRepo: "b",
    });
    await expect.element(page.getByText("Epic 7")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Epic 3451");
  });

  it("renders above the empty state when the herd has no sessions", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      git: {},
      epics: { [key]: observed },
      activeEpicKeys: new Set([key]),
      drain,
      repoFilter: new Set(["/repo/a"]),
      filteredRepo: "a",
    });
    await expect.element(page.getByText("Epic 3451")).toBeInTheDocument();
    const empty = page.getByText(m.herd_repo_filter_empty({ repo: "a" }));
    await expect.element(empty).toBeInTheDocument();
    const head = document.querySelector(".epic-head")!;
    expect(
      head.compareDocumentPosition(empty.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("follows the groups with sessions and reports the rendered order", async () => {
    const onrenderedepicgroups = vi.fn();
    // #9000 sorts after #3451 by number, so only "groups with sessions first" puts it ahead.
    const populated = epicOf(9000, [child(9001, { state: "running" })]);
    render(Herd, {
      ...base,
      sessions: [session({ id: "g1", name: "grouped child", issueNumber: 9001 })],
      git: {},
      epics: { [key]: observed, "/repo/a#9000": populated },
      activeEpicKeys: new Set([key, "/repo/a#9000"]),
      drain,
      onrenderedepicgroups,
    });
    await expect.element(page.getByText("grouped child")).toBeInTheDocument();
    await expect
      .poll(() => onrenderedepicgroups.mock.calls.at(-1)?.[0])
      .toEqual(["/repo/a#9000", key]);
    const titles = [...document.querySelectorAll(".epic-head .title")].map((t) => t.textContent);
    expect(titles).toEqual(["Epic 9000", "Epic 3451"]);
  });

  it("collapsed: keeps the header and its no-agent chip, hides the wait note", async () => {
    const oncollapsetoggle = vi.fn();
    render(Herd, {
      ...base,
      sessions: [loose],
      git: {},
      epics: { [key]: observed },
      activeEpicKeys: new Set([key]),
      drain,
      collapsedKeys: new Set([key]),
      oncollapsetoggle,
    });
    await expect.element(page.getByText("Epic 3451")).toBeInTheDocument();
    expect(document.querySelector(".cue-no-agent")).not.toBeNull();
    expect(document.querySelector(".epic-sessionless")).toBeNull();
    (document.querySelector(".epic-toggle") as HTMLButtonElement).click();
    expect(oncollapsetoggle).toHaveBeenCalledWith(key);
  });

  it("opens the epic menu from the header and from the session-less note", async () => {
    const onaskepic = vi.fn();
    const oncollapsetoggle = vi.fn();
    await render(Herd, {
      ...base,
      sessions: [loose],
      git: {},
      epics: { [key]: observed },
      activeEpicKeys: new Set([key]),
      drain,
      onaskepic,
      oncollapsetoggle,
    });
    const rightClick = (el: Element) => {
      const e = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 40,
      });
      el.dispatchEvent(e);
      return e;
    };
    const menu = page.getByRole("menu", { name: m.epicmenu_label() });

    expect(rightClick(document.querySelector(".epic-toggle")!).defaultPrevented).toBe(true);
    await expect.element(menu).toBeVisible();
    expect(oncollapsetoggle).not.toHaveBeenCalled();
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskepic).toHaveBeenCalledWith("/repo/a", 3451);
    await expect.element(menu).not.toBeInTheDocument();

    expect(rightClick(document.querySelector(".epic-sessionless")!).defaultPrevented).toBe(true);
    await expect.element(menu).toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: m.epic_pause(), exact: true }))
      .toBeVisible();
  });
});

describe("Herd epic-child preview badge", () => {
  // Regression guard: epic-child rows must pass withPreview=true so a live preview
  // port surfaces the Preview badge. If HerdEpicGroups were to pass withPreview=false
  // the badge would silently disappear for grouped sessions.
  afterEach(() => {
    // no module-singleton state to clean up for this test
  });

  it("renders the Preview badge for an epic-grouped child session with a live preview port", async () => {
    const epicChild = (number: number): import("#lib/types.js").EpicChild => ({
      number,
      title: `child ${number}`,
      url: "",
      order: number,
      body: "",
      blockedBy: [],
      state: "running",
      sessionId: null,
      prNumber: null,
      issueClosed: false,
      claimed: false,
    });
    const epic = (children: import("#lib/types.js").EpicChild[]): import("#lib/types.js").Epic => ({
      repoPath: "/repo/a",
      parentIssueNumber: 100,
      parentTitle: "Big epic",
      source: "native",
      children,
      warnings: [],
      run: { repoPath: "/repo/a", parentIssueNumber: 100, mode: "auto", status: "running" },
    });
    const epics = { "/repo/a#100": epic([epicChild(11)]) };
    const activeEpicKeys = new Set(["/repo/a#100"]);

    render(Herd, {
      ...base,
      sessions: [session({ id: "eg1", name: "epic grouped session", issueNumber: 11 })],
      git: {},
      epics,
      activeEpicKeys,
      // live preview port on the epic-grouped session
      preview: { eg1: 5173 },
      previewServe: { eg1: "ok" as const },
      onpreview: vi.fn(),
    });

    // The .preview-badge span renders "Preview" when previewPort is non-null.
    // This fails if HerdEpicGroups passes withPreview=false to HerdGroup.
    await expect.element(page.getByText("Preview")).toBeInTheDocument();
    // Confirm it's inside the epic-children rail (not some other badge)
    const rail = document.querySelector(".epic-children")!;
    expect(rail).not.toBeNull();
    expect(rail.textContent).toContain("Preview");
  });
});

describe("Herd reviewer-running preview badge", () => {
  // reviews is a module singleton — clear after each test
  afterEach(() => {
    reviews.setReviewing("rv", false);
  });

  it("renders the Preview badge for a critic-reviewing session that has a live preview port", async () => {
    // A session in the reviewer-running bucket (inReview=true) with a live preview
    // port. The reviewerRunning partition has withPreview=true — if it were false the
    // previewPort would be coerced to null and the badge would not render, breaking
    // the preview UX for sessions under critic review.
    reviews.setReviewing("rv", true);
    render(Herd, {
      ...base,
      sessions: [session({ id: "rv", name: "critic session", status: "idle" })],
      git: { rv: openPr },
      preview: { rv: 5173 },
      previewServe: { rv: "ok" as const },
      onpreview: vi.fn(),
    });
    // The .preview-badge span renders the text "Preview" when previewPort is non-null
    await expect.element(page.getByText("Preview")).toBeInTheDocument();
  });
});

describe("Herd rework-running group", () => {
  afterEach(() => {
    reviews.setReviewing("review", false);
    reviews.drop("rework");
  });

  it("renders in the same order as railOrder, including working-while-blocked REWORK", async () => {
    const sessions = [
      session({ id: "wait", name: "waiting reviewer", status: "idle" }),
      session({ id: "rework", name: "rework active", status: "blocked" }),
      session({ id: "review", name: "review active", status: "running" }),
      session({ id: "ci", name: "ci active", status: "running" }),
      session({ id: "active", name: "plain active", status: "running" }),
    ];
    const git = {
      wait: {
        kind: "github",
        state: "open",
        checks: "success",
        deployConfigured: false,
        handoff: "reviewer",
        handoffWho: "scoop",
      },
      ci: {
        kind: "github",
        state: "open",
        checks: "pending",
        deployConfigured: false,
      },
      rework: {
        kind: "github",
        state: "open",
        checks: "failure",
        deployConfigured: false,
      },
    } satisfies Record<string, GitState>;
    const workingBlocked = { rework: true };
    reviews.setReviewing("review", true);
    reviews.apply({ id: "rework", review: changesReview("rework") });

    render(Herd, {
      ...base,
      sessions,
      git,
      workingBlocked,
    });

    await expect.element(page.getByText(/Rework running \(1\)/i)).toBeInTheDocument();
    const rendered = [...document.querySelectorAll<HTMLElement>("[data-unit-id]")].map(
      (el) => el.dataset.unitId,
    );
    const ordered = railOrder(
      sessions,
      git,
      (id) => reviews.isReviewing(id) || planGates.isReviewing(id),
      (s) =>
        isReworkRunning(
          s,
          { planGate: planGates.map[s.id], review: reviews.map[s.id] },
          workingBlocked,
          Date.now(),
        ),
      0,
      "all",
      workingBlocked,
    );

    expect(rendered).toEqual(ordered);
    expect(rendered).toEqual(["active", "review", "rework", "ci", "wait"]);
  });
});

describe("Herd stage-explainer info icon", () => {
  it("renders a stage-help 'i' in a lifecycle header, in the right-aligned cluster", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "rdy", readyToMerge: true })],
      git: { rdy: openPr },
    });
    // The reused newtask_info_aria ("Explain: {topic}") identifies the button by stage name.
    await expect
      .element(page.getByRole("button", { name: "Explain: Ready to merge" }))
      .toBeInTheDocument();
    // It sits inside the ready header's right-aligned cluster (rightmost affordance).
    const info = document.querySelector(".ready-head .head-right .info");
    expect(info).toBeTruthy();
  });

  it("renders the 'i' glyph verbatim (not uppercased by the header's .micro transform)", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "rdy", readyToMerge: true })],
      git: { rdy: openPr },
    });
    const info = document.querySelector(".ready-head .info") as HTMLElement | null;
    expect(info).toBeTruthy();
    // Without the text-transform:none reset the lowercase "i" would render as "I".
    expect(getComputedStyle(info!).textTransform).toBe("none");
  });
});

// jumpFlashId is the page's post-jump "look here" signal. It has to survive the whole
// prop path (Herd → rowCtx → HerdGroup → UnitRow) and land on exactly ONE row —
// a flash on the wrong row would restate the very confusion the flash exists to end.
describe("Herd jump flash", () => {
  const flashed = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-unit-id]")]
      .filter((el) => getComputedStyle(el).outlineStyle !== "none")
      .map((el) => el.getAttribute("data-unit-id"));

  it("outlines only the jumped-to row", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [session({ id: "a" }), session({ id: "b" }), session({ id: "c" })],
      git: {},
      selectedId: "b",
      jumpFlashId: "b",
    });
    await expect.poll(() => flashed(screen.container)).toEqual(["b"]);
  });

  it("no jumpFlashId: no row is outlined, selection alone stays quiet", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [session({ id: "a" }), session({ id: "b" })],
      git: {},
      selectedId: "b",
    });
    await expect.poll(() => flashed(screen.container)).toEqual([]);
  });

  it("a flash whose row is no longer selected goes dark instead of stranding an outline", async () => {
    // The selection can move out from under a running flash: a click or j/k inside the
    // ~1.5s window, or the page reassigning selectedId when a session is decommissioned
    // or its merged rows are cleared. The loudest cue in the rail must not stay parked on
    // a row the terminal is no longer showing — that IS the bug this path fixes.
    const props = {
      ...base,
      sessions: [session({ id: "a" }), session({ id: "b" })],
      git: {},
      selectedId: "a",
      jumpFlashId: "a",
    };
    const screen = await render(Herd, props);
    await expect.poll(() => flashed(screen.container)).toEqual(["a"]);

    await screen.rerender({ ...props, selectedId: "b" });
    await expect.poll(() => flashed(screen.container)).toEqual([]);
  });
});

// The model segment earns its place in a row only when the rail is showing more than one model.
// Where the unit tests pin the decision, these pin the WIRING: the flag is derived over the full
// visible set and reaches every row, and suppressing it leaves no dangling separator behind.
describe("Herd model label", () => {
  // The task-id button contributes its own layout whitespace, so collapse runs before comparing —
  // these assert the SEGMENTS, not the row's internal spacing.
  const meta = (container: HTMLElement) =>
    [...container.querySelectorAll(".meta-text")].map((el) =>
      el.textContent!.replace(/\s+/g, " ").trim(),
    );

  it("one model across the rail: no row prints it, and no row is left with a trailing separator", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", runtimeModel: "claude-opus-5" }),
        session({ id: "b", desig: "TASK-02", runtimeModel: "claude-opus-5" }),
      ],
      git: {},
    });
    await expect.poll(() => meta(screen.container)).toEqual(["TASK-01", "TASK-02"]);
  });

  it("a second model on display brings the label back on every row", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", runtimeModel: "claude-opus-5" }),
        session({ id: "b", desig: "TASK-02", runtimeModel: "gpt-6-astra" }),
      ],
      git: {},
    });
    await expect
      .poll(() => meta(screen.container))
      .toEqual(["TASK-01 · Opus 5", "TASK-02 · GPT-6 Astra"]);
  });

  it("a session with no known model does not by itself make a mix", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", runtimeModel: "claude-opus-5" }),
        session({ id: "b", desig: "TASK-02" }),
      ],
      git: {},
    });
    await expect.poll(() => meta(screen.container)).toEqual(["TASK-01", "TASK-02"]);
  });

  it("the decision spans the whole visible list, not one group", async () => {
    // The differing model sits in the Merged group at the bottom while the other row is active.
    // A per-group decision would hide the label on the active row; deriving over `shown` (before
    // grouping) is what makes both rows agree.
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", runtimeModel: "claude-opus-5" }),
        session({ id: "b", desig: "TASK-02", runtimeModel: "gpt-6-astra" }),
      ],
      git: { b: { kind: "github", state: "merged", checks: "success", deployConfigured: false } },
    });
    await expect
      .poll(() => meta(screen.container))
      .toEqual(["TASK-01 · Opus 5", "TASK-02 · GPT-6 Astra"]);
  });

  it("the effort segment is unaffected when the model is suppressed", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({
          id: "a",
          desig: "TASK-01",
          runtimeModel: "claude-opus-5",
          runtimeEffort: "high",
        }),
        session({ id: "b", desig: "TASK-02", runtimeModel: "claude-opus-5" }),
      ],
      git: {},
    });
    await expect.poll(() => meta(screen.container)).toEqual(["TASK-01 · High", "TASK-02"]);
  });
});

// The CLI chip is the label the operator actually sees repeated on an all-Claude herd, so it gets
// the same gate as the model segment — and its own, independent decision.
describe("Herd CLI chip", () => {
  const chips = (container: HTMLElement) =>
    [...container.querySelectorAll(".cli-badge")].map((el) => el.textContent!.trim());

  it("one CLI across the rail: no row wears the chip", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", agentProvider: "claude" }),
        session({ id: "b", desig: "TASK-02", agentProvider: "claude" }),
      ],
      git: {},
    });
    await expect.poll(() => chips(screen.container)).toEqual([]);
  });

  it("a second CLI on display puts the chip on every row, Claude included", async () => {
    // Chips must not appear on the Codex rows alone: "no chip" would then be an invisible
    // convention for Claude, which is what CliBadge's always-on rendering originally guarded.
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", agentProvider: "claude" }),
        session({ id: "b", desig: "TASK-02", agentProvider: "codex" }),
      ],
      git: {},
    });
    await expect
      .poll(() => chips(screen.container))
      .toEqual([m.clibadge_label_claude(), m.clibadge_label_codex()]);
  });

  it("a pre-field row is Claude, not a second CLI", async () => {
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({ id: "a", desig: "TASK-01", agentProvider: "claude" }),
        session({ id: "b", desig: "TASK-02", agentProvider: undefined }),
      ],
      git: {},
    });
    await expect.poll(() => chips(screen.container)).toEqual([]);
  });

  it("the CLI and model decisions are independent", async () => {
    // Two Claude models: name the models, but say "Claude" nowhere — there is only one CLI.
    const screen = await render(Herd, {
      ...base,
      sessions: [
        session({
          id: "a",
          desig: "TASK-01",
          agentProvider: "claude",
          runtimeModel: "claude-opus-5",
        }),
        session({
          id: "b",
          desig: "TASK-02",
          agentProvider: "claude",
          runtimeModel: "claude-fable-5-1",
        }),
      ],
      git: {},
    });
    await expect.poll(() => chips(screen.container)).toEqual([]);
    expect(
      [...screen.container.querySelectorAll(".meta-text")].map((el) =>
        el.textContent!.replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["TASK-01 · Opus 5", "TASK-02 · Fable 5.1"]);
  });
});

describe("Herd epics to land", () => {
  const completed = (over: Partial<CompletedEpic> = {}): CompletedEpic => ({
    repoPath: "/repo/a",
    parentIssueNumber: 327,
    parentTitle: "Completed epic",
    completedAt: 0,
    children: [],
    landingState: "pending",
    landingPrNumber: null,
    landingPrUrl: null,
    migrationPaths: [],
    migrationsAckedAt: null,
    landingConflictReworkCount: 0,
    ...over,
  });
  const p = {
    ...base,
    sessions: [session({ id: "ready", readyToMerge: true })],
    git: { ready: openPr },
  };
  afterEach(() => {
    document.body.innerHTML = "";
    localStorage.removeItem("shepherd:epics-band-collapsed");
  });
  it("remembers the collapse choice across a Herd remount", async () => {
    const props = { ...p, completedEpics: [completed({ landingState: "none" })] };
    const first = await render(Herd, props);
    await page.getByRole("button", { name: "Epics to land (1)", exact: true }).click();
    first.unmount();
    await render(Herd, props);
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("false");
  });
  it("restores an explicit expand over the auto-collapse", async () => {
    localStorage.setItem("shepherd:epics-band-collapsed", "0");
    await render(Herd, { ...p, completedEpics: [completed()] });
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("true");
  });
  it("keeps epics to land above epic groups and partitions in every landing state", async () => {
    // A queued epic paused until this landing merges, with no child session yet.
    const queued: Epic = {
      repoPath: "/repo/a",
      parentIssueNumber: 3871,
      parentTitle: "Queued epic",
      source: "native",
      children: [],
      warnings: [],
      run: { repoPath: "/repo/a", parentIssueNumber: 3871, mode: "auto", status: "paused" },
    };
    const onTop = () => {
      const band = document.querySelector(".band")!;
      for (const below of [".epic-sessionless", ".ready-head"])
        expect(
          band.compareDocumentPosition(document.querySelector(below)!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      expect(document.querySelectorAll(".band")).toHaveLength(1);
    };
    // Shepherd is still landing it (nothing for the operator to do): auto-collapsed, yet on top.
    const { rerender } = await render(Herd, {
      ...p,
      epics: { "/repo/a#3871": queued },
      activeEpicKeys: new Set(["/repo/a#3871"]),
      completedEpics: [completed()],
    });
    onTop();
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("false");
    await rerender({ completedEpics: [completed({ landingState: "none" })] });
    onTop();
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("true");
    await page.getByRole("button", { name: "Epics to land (1)", exact: true }).click();
    await rerender({ completedEpics: [completed()] });
    onTop();
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("false");
    await rerender({ completedEpics: [completed({ landingState: "none" })] });
    onTop();
    expect(document.querySelector(".band-head")!.getAttribute("aria-expanded")).toBe("false");
  });
  it("renders actionable epics even without live sessions", async () => {
    await render(Herd, {
      ...base,
      sessions: [],
      git: {},
      completedEpics: [completed({ landingState: "none" })],
    });
    await expect.element(page.getByText("Completed epic", { exact: true })).toBeInTheDocument();
  });
  it.each(["done", "owed"] as const)("keeps epics hidden in the %s lens", async (filter) => {
    await render(Herd, { ...p, filter, completedEpics: [completed({ landingState: "none" })] });
    expect(document.querySelector(".band")).toBeNull();
  });
});

describe("Herd with connected machines (#3055)", () => {
  const mac = { instanceId: "m1", name: "MacBook", platform: "macos" };
  const studio = { instanceId: "m2", name: "Studio", platform: "linux" };
  const LIVE = { state: "connected" as const, since: 0 };
  const DOWN = { state: "disconnected" as const, since: 0 };
  const instance = (host: typeof mac, createdAt: number, status = "connected") =>
    ({ instanceId: host.instanceId, name: host.name, createdAt, status }) as RemoteInstance;
  const row = (id: string) => document.querySelector(`[data-unit-id="${id}"]`);
  const follows = (first: Element | null, second: Element | null) =>
    !!(first!.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING);

  afterEach(() => {
    machines.list = [];
    machines.self = null;
  });

  it("a mirrored session waiting on you sits in Your turn beside local ones, labelled", async () => {
    machines.list = [instance(mac, 1)];
    render(Herd, {
      ...base,
      sessions: [session({ id: "l1", name: "local one", createdAt: 1 })],
      remoteSessions: [
        session({
          id: "r1",
          name: "on mac",
          createdAt: 2,
          host: mac,
          connection: LIVE,
          git: openPr,
        }),
      ],
      git: { l1: openPr },
    });
    await expect.element(page.getByText(/Your turn \(2\)/)).toBeInTheDocument();
    expect(follows(row("l1"), row("r1"))).toBe(true);
    const label = row("r1")!.querySelector<HTMLElement>(".machine-badge")!;
    expect(label.textContent).toBe("MacBook");
    expect(label.getAttribute("style")).toContain("--color-data-1");
    expect(row("l1")!.querySelector(".machine-badge")).toBeNull();
  });

  it("a mirrored session handed off to a named reviewer names them in the header", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      remoteSessions: [
        session({
          id: "r1",
          host: mac,
          connection: LIVE,
          git: { ...openPr, handoff: "reviewer", handoffWho: "scoop" },
        }),
      ],
      git: {},
    });
    await expect
      .element(page.getByText(m.herd_waiting_reviewer_group({ who: "scoop", count: 1 })))
      .toBeInTheDocument();
  });

  it("without PR state a mirrored session lands where its status puts it", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      remoteSessions: [session({ id: "r1", status: "blocked", host: mac, connection: LIVE })],
      git: {},
    });
    await expect.element(page.getByText(/Your turn/)).not.toBeInTheDocument();
    expect(row("r1")).not.toBeNull();
  });

  it("looks as before while no machine is connected", async () => {
    render(Herd, { ...base, sessions: [session({ id: "l1" })], git: {} });
    await expect.element(page.getByRole("button", { name: /task one/ })).toBeInTheDocument();
    expect(document.querySelector(".machine-bar")).toBeNull();
    expect(document.querySelector(".machine-badge")).toBeNull();
  });

  it("the machine bar lists every machine with its count, 0 included, and filters", async () => {
    machines.list = [instance(mac, 1), instance(studio, 2, "unreachable")];
    machines.self = { instanceId: "self", name: "moes-tavern" } as InstanceIdentity;
    render(Herd, {
      ...base,
      sessions: [session({ id: "l1", name: "local one" })],
      remoteSessions: [session({ id: "r1", name: "on mac", host: mac, connection: LIVE })],
      git: {},
    });
    const bar = page.getByRole("group", { name: m.herd_machines_label() });
    await expect.element(bar).toBeInTheDocument();
    const chips = [...document.querySelectorAll(".machine-bar .chip")].map((c) =>
      c.textContent!.replace(/\s+/g, " ").trim(),
    );
    expect(chips).toEqual([
      `${m.herd_machine_all()} 2`,
      "moes-tavern 1",
      "MacBook 1",
      `Studio 0 ${m.remote_state_disconnected()}`,
    ]);

    await page.getByRole("button", { name: /^MacBook/ }).click();
    await expect
      .element(page.getByRole("button", { name: /^MacBook/ }))
      .toHaveAttribute("aria-pressed", "true");
    expect(row("l1")).toBeNull();
    expect(row("r1")).not.toBeNull();

    await page.getByRole("button", { name: /^Studio/ }).click();
    await expect
      .element(page.getByText(m.herd_machine_empty({ machine: "Studio" })))
      .toBeInTheDocument();

    await page.getByRole("button", { name: /^moes-tavern/ }).click();
    await expect.element(page.getByRole("button", { name: /local one/ })).toBeInTheDocument();
    expect(row("r1")).toBeNull();
  });

  it("a disconnected machine's cards are dimmed, say how old they are, and offer no actions", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      remoteSessions: [
        session({ id: "r1", name: "on mac", host: mac, connection: LIVE }),
        session({ id: "r2", name: "on studio", host: studio, connection: DOWN }),
      ],
      git: {},
      ondecommission: () => {},
    });
    await expect.element(page.getByRole("button", { name: /on studio/ })).toBeInTheDocument();
    expect(row("r2")!.classList.contains("link-lost")).toBe(true);
    expect(row("r1")!.classList.contains("link-lost")).toBe(false);
    expect(row("r2")!.querySelector(".remote-offline")).not.toBeNull();
    // Decommission works on the live machine only; the lost one's ✕ is disabled and explains why.
    expect(row("r1")!.querySelector(".row-decom")!.getAttribute("aria-disabled")).toBeNull();
    expect(row("r2")!.querySelector(".row-decom")!.getAttribute("aria-disabled")).toBe("true");
  });

  it("a mirrored ready PR never arms the merge train", async () => {
    render(Herd, {
      ...base,
      sessions: [],
      remoteSessions: [
        session({ id: "r1", readyToMerge: true, host: mac, connection: LIVE, git: openPr }),
      ],
      git: {},
      onmergetrain: () => {},
    });
    await expect.element(page.getByText(/Ready to merge \(1\)/i)).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Merge train" })).not.toBeInTheDocument();
  });

  const dispatch = {
    id: "d-1",
    state: "unknown",
    host: mac,
    summary: "Port the settings screen",
    createdAt: 1,
    updatedAt: 1,
  } as const;
  const withDispatch = {
    ...base,
    sessions: [session({ id: "l1", status: "blocked" })],
    remoteDispatches: [dispatch],
    git: {},
  };

  it("unconfirmed tasks lead the all lens with their machine's label", async () => {
    render(Herd, withDispatch);
    const dispatchRow = page.getByRole("group", {
      name: m.remote_dispatch_row_aria({ machine: "MacBook", state: m.remote_dispatch_unknown() }),
    });
    await expect.element(dispatchRow).toBeInTheDocument();
    expect(follows(dispatchRow.element(), row("l1"))).toBe(true);
    expect(dispatchRow.element().querySelector(".machine-badge")!.textContent).toBe("MacBook");
  });

  it("unconfirmed tasks stay out of the Ready lens", async () => {
    render(Herd, { ...withDispatch, filter: "ready" });
    await expect.element(page.getByRole("button", { name: /task one/ })).toBeInTheDocument();
    expect(document.querySelector(".dispatch-row")).toBeNull();
  });

  it("the Ready lens keeps a waiting mirrored session and drops a working one", async () => {
    render(Herd, {
      ...base,
      filter: "ready",
      sessions: [],
      remoteSessions: [
        session({ id: "r1", name: "waits", status: "blocked", host: mac, connection: LIVE }),
        session({ id: "r2", name: "works", status: "running", host: mac, connection: LIVE }),
      ],
      git: {},
    });
    await expect.element(page.getByRole("button", { name: /waits/ })).toBeInTheDocument();
    expect(row("r2")).toBeNull();
  });

  it("keeps them out of the Done lens", async () => {
    render(Herd, {
      ...base,
      filter: "done",
      sessions: [],
      remoteSessions: [session({ id: "r1", host: mac, connection: LIVE })],
      git: {},
    });
    expect(row("r1")).toBeNull();
  });
});

describe("Herd footer", () => {
  it("pins the footer under the scrolling list, inside the panel", async () => {
    const footer = createRawSnippet(() => ({
      render: () => `<div class="test-footer">slot</div>`,
    }));
    render(Herd, { ...base, sessions: [], git: {}, footer });
    const el = document.querySelector(".test-footer")!;
    expect(el.parentElement?.classList.contains("panel")).toBe(true);
    expect(el.previousElementSibling?.classList.contains("units")).toBe(true);
  });
});

// #3016: an integrated child whose session on another machine is still to settle there — offline,
// with every child of its epic integrated (the herd dropped the epic) and no mirror row for it.
describe("Herd open settles of integrated children elsewhere (#3016)", () => {
  const mac = { instanceId: "mac-1", name: "macbook", platform: "macos" };
  const drain: Record<string, DrainStatus> = {
    "/repo/a": {
      repoPath: "/repo/a",
      enabled: false,
      paused: false,
      reason: null,
      detail: null,
      queued: 0,
      inFlight: 0,
      max: 2,
      epicParent: null,
      remoteSettle: [
        {
          issueNumber: 3013,
          parentIssueNumber: 3016,
          host: mac,
          sessionId: "mac-145",
          reason: "offline",
        },
      ],
    },
  };
  const label = () =>
    m.integrated_chip_remote({
      parent: "3016",
      host: "macbook",
      status: m.integrated_offline_status(),
    });
  const rowLabel = () => m.integrated_pending_row_aria({ machine: "macbook", issue: "3013" });

  it("shows the open settle with no epic and no listed session at all", async () => {
    render(Herd, { ...base, sessions: [], git: {}, drain });
    await expect.element(page.getByRole("group", { name: rowLabel() })).toBeInTheDocument();
    await expect.element(page.getByText(label())).toBeInTheDocument();
  });

  it("shows it beside listed sessions, under the lifecycle groups", async () => {
    render(Herd, {
      ...base,
      sessions: [session({ id: "n1", name: "unrelated task" })],
      git: {},
      drain,
    });
    await expect.element(page.getByText("unrelated task")).toBeInTheDocument();
    await expect.element(page.getByRole("group", { name: rowLabel() })).toBeInTheDocument();
  });

  it("leaves it to the session's own row once the mirror lists that session", async () => {
    const listed = session({
      id: "mac-145",
      name: "settle me",
      host: mac,
      connection: { state: "connected", since: 0 },
      issueNumber: 3013,
      git: { ...openPr, state: "merged", number: 3955 },
    });
    render(Herd, { ...base, sessions: [], remoteSessions: [listed], git: {}, drain });
    await expect.element(page.getByText("settle me")).toBeInTheDocument();
    expect(document.querySelector(".settle-row")).toBeNull();
    await expect.element(page.getByText(label())).toBeInTheDocument(); // the row's own note
  });
});
