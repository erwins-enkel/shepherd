import { describe, it, expect, vi } from "vitest";
import type { DrainRunSummary, DrainStatus, Epic, EpicChild } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  epicAskQuestion,
  epicContextModel,
  epicParentUrl,
  type EpicMenuActions,
} from "./epic-menu";
import { visibleGroups, type CtxModel } from "./model";

const REPO = "/repo/a";
const PARENT_URL = "https://github.com/o/r/issues/10";

const child = (number: number, url = `https://github.com/o/r/issues/${number}`): EpicChild => ({
  number,
  title: `child ${number}`,
  url,
  order: number,
  body: "",
  blockedBy: [],
  state: "ready",
  sessionId: null,
  prNumber: null,
  issueClosed: false,
  claimed: false,
});
const epic = (run: Partial<Epic["run"]> = {}, over: Partial<Epic> = {}): Epic => ({
  repoPath: REPO,
  parentIssueNumber: 10,
  parentTitle: "Epic 10",
  source: "native",
  children: [{ ...child(11), state: "merged" }, child(12)],
  warnings: [],
  run: { repoPath: REPO, parentIssueNumber: 10, mode: "auto", status: "running", ...run },
  ...over,
});
const summary = (over: Partial<DrainRunSummary> = {}): DrainRunSummary => ({
  leadingEpic: 10,
  windingDown: [],
  slots: { used: 0, max: 1, holders: [] },
  next: [],
  after: [],
  ...over,
});
const drain = (over: Partial<DrainStatus> = {}): DrainStatus => ({
  repoPath: REPO,
  enabled: true,
  paused: false,
  reason: null,
  detail: null,
  queued: 0,
  inFlight: 0,
  max: 1,
  epicParent: 10,
  runSummary: summary(),
  ...over,
});

function actions(over: Partial<EpicMenuActions> = {}): EpicMenuActions {
  return {
    ask: vi.fn(),
    details: vi.fn(),
    diagnose: vi.fn(),
    approve: vi.fn(),
    pause: vi.fn(),
    start: vi.fn(),
    unqueue: vi.fn(),
    toggleMode: vi.fn(),
    importStructure: vi.fn(),
    openForge: vi.fn(),
    end: vi.fn(),
    ...over,
  };
}

type Input = Parameters<typeof epicContextModel>[0];
const build = (over: Partial<Input> = {}) =>
  epicContextModel({
    parent: 10,
    title: "Epic 10",
    epic: epic(),
    drain: drain(),
    actions: actions(),
    ...over,
  });
const keys = (model: CtxModel) => visibleGroups(model).flatMap((g) => g.items.map((i) => i.key));
const find = (model: CtxModel, key: string) =>
  visibleGroups(model)
    .flatMap((g) => g.items)
    .find((i) => i.key === key);

describe("epicContextModel", () => {
  // #3892: a closed epic the Repos overview fetched only so a session's "Go to #N" reaches its
  // child. Starting it would reset its completion, so nothing that runs or ends it is offered.
  it("readOnly: no run or danger block even where an idle epic could start; reads closed", () => {
    const idle = epic({ status: "idle" }, { source: "markdown", parentUrl: PARENT_URL });
    const free = drain({ epicParent: null, runSummary: summary({ leadingEpic: null }) });
    expect(keys(build({ epic: idle, drain: free }))).toContain("start");

    const model = build({ epic: idle, drain: free, readOnly: true });
    expect(keys(model)).toEqual(["ask", "details", "diagnose", "github"]);
    expect(model.danger).toEqual([]);
    expect(model.head.state).toEqual({ label: m.ctxmenu_state_closed(), tone: "done" });
  });

  it("orders understand → run → open → danger", () => {
    const model = build({
      epic: epic({ mode: "attended" }, { source: "markdown", parentUrl: PARENT_URL }),
      drain: drain({ reason: "awaiting_approval" }),
    });
    expect(keys(model)).toEqual([
      "ask",
      "details",
      "diagnose",
      "approve",
      "pause",
      "attended",
      "import",
      "github",
      "end",
    ]);
    expect(visibleGroups(model).map((g) => g.key)).toEqual(["understand", "run", "open", "danger"]);
    expect(visibleGroups(model)[1]!.heading).toBe(m.ctxmenu_group_run());
    expect(find(model, "attended")).toMatchObject({ checked: true, icon: "✓" });
  });

  it("paused: resume is a two-click with its question", () => {
    const model = build({ epic: epic({ status: "paused" }) });
    expect(find(model, "start")).toMatchObject({
      label: m.epicmenu_resume(),
      confirm: m.hold_cta_epic_resume_arm(),
    });
    expect(find(model, "pause")).toBeUndefined();
    expect(find(model, "attended")).toMatchObject({ checked: false, icon: "☐" });
  });

  it("stopped with nothing leading: start is a two-click", () => {
    const model = build({
      epic: epic({ status: "idle" }),
      drain: drain({ epicParent: null, runSummary: summary({ leadingEpic: null }) }),
    });
    expect(find(model, "start")).toMatchObject({
      label: m.epic_start(),
      confirm: m.hold_cta_epic_start_arm(),
    });
    expect(find(model, "end")).toBeUndefined();
  });

  it("queued: unqueue only, and the context line names its place", () => {
    const model = build({
      epic: epic({ status: "idle" }),
      drain: drain({ epicParent: 20, runSummary: summary({ leadingEpic: 20, queued: [20, 10] }) }),
    });
    expect(keys(model)).toContain("unqueue");
    expect(find(model, "start")).toBeUndefined();
    expect(find(model, "end")).toBeUndefined();
    expect(model.head.state).toEqual({ label: m.epic_role_queued({ position: 2 }), tone: "idle" });
  });

  it("the context line: #n · EPIC in amber · state · title", () => {
    const head = build().head;
    expect(head).toMatchObject({ id: "#10", kind: m.ctxmenu_kind_epic(), accent: true });
    expect(head.title).toBe("Epic 10");
    expect(head.state).toEqual({
      label: m.ctxmenu_state_leads({ merged: 1, total: 2 }),
      tone: "running",
    });
    expect(build({ drain: drain({ reason: "awaiting_approval" }) }).head.state).toEqual({
      label: m.ctxmenu_state_awaiting(),
      tone: "review",
    });
    // another epic's approval wait is not this epic's
    expect(
      build({ drain: drain({ reason: "awaiting_approval", epicParent: 20 }) }).head.state.label,
    ).toBe(m.ctxmenu_state_leads({ merged: 1, total: 2 }));
    expect(build({ epic: epic({ status: "paused" }) }).head.state).toEqual({
      label: m.ctxmenu_state_paused(),
      tone: "warn",
    });
    expect(
      build({ epic: epic({ status: "idle" }), drain: drain({ runSummary: summary() }) }).head.state,
    ).toEqual({ label: m.ctxmenu_state_stopped(), tone: "idle" });
  });

  it("without the record: the context line from the summary, no run or danger block", () => {
    const model = build({
      epic: undefined,
      summary: { status: "running", merged: 3, total: 7 },
      issueUrl: PARENT_URL,
    });
    expect(model.head.state.label).toBe(m.ctxmenu_state_leads({ merged: 3, total: 7 }));
    expect(keys(model)).toEqual(["ask", "details", "diagnose", "github"]);
    expect(model.danger).toEqual([]);
  });

  it("without the record: Import structure from a markdown summary, never read-only", () => {
    const summary = { status: "idle" as const, merged: 0, total: 3 };
    const runKeys = (model: CtxModel) =>
      visibleGroups(model)
        .find((g) => g.key === "run")
        ?.items.map((i) => i.key) ?? [];
    const markdown = build({ epic: undefined, summary: { ...summary, source: "markdown" } });
    expect(runKeys(markdown)).toEqual(["import"]);
    expect(
      runKeys(
        build({ epic: undefined, summary: { ...summary, source: "markdown" }, readOnly: true }),
      ),
    ).toEqual([]);
    expect(runKeys(build({ epic: undefined, summary: { ...summary, source: "native" } }))).toEqual(
      [],
    );
  });

  it("leaves out ask and details without a host for them", () => {
    expect(keys(build({ actions: actions({ ask: undefined, details: undefined }) }))[0]).toBe(
      "diagnose",
    );
  });

  it("ending names the queued epic that starts next", () => {
    expect(find(build(), "end")).toMatchObject({
      confirm: m.epicmenu_stop_confirm(),
      title: m.epicmenu_stop_title(),
    });
    const withQueue = build({ drain: drain({ runSummary: summary({ queued: [30] }) }) });
    expect(find(withQueue, "end")!.title).toBe(m.epic_stop_promotes_title({ epic: 30 }));
  });

  it("GitHub opens the parent issue", () => {
    const openForge = vi.fn();
    const model = build({
      epic: epic({}, { parentUrl: PARENT_URL, children: [child(11, "")] }),
      actions: actions({ openForge }),
    });
    find(model, "github")!.onselect();
    expect(openForge).toHaveBeenCalledWith(PARENT_URL);
  });
});

describe("epicParentUrl", () => {
  it("a loaded record: its parentUrl, else one derived from a child — never the row's URL", () => {
    const other = "https://github.com/o/r/issues/999";
    expect(epicParentUrl(epic({}, { parentUrl: PARENT_URL }), other)).toBe(PARENT_URL);
    expect(epicParentUrl(epic(), other)).toBe(PARENT_URL); // derived from child #11
    expect(epicParentUrl(epic({}, { children: [child(11, "")] }), other)).toBeNull();
  });

  it("while the record loads: the row's URL", () => {
    expect(epicParentUrl(undefined, PARENT_URL)).toBe(PARENT_URL);
    expect(epicParentUrl(undefined)).toBeNull();
  });

  it("skips unsafe values", () => {
    expect(epicParentUrl(undefined, "javascript:alert(1)")).toBeNull();
    const unsafe = epic({}, { parentUrl: "javascript:alert(1)", children: [child(11, "")] });
    expect(epicParentUrl(unsafe)).toBeNull();
    expect(keys(build({ epic: unsafe }))).not.toContain("github");
  });
});

describe("herd and Repos overview build the same menu", () => {
  // The herd hands the menu its group's record; the Repos overview the same record plus the list
  // summary and the row's own issue URL.
  const herd = (e: Epic, d: DrainStatus) => keys(build({ epic: e, drain: d }));
  const repos = (e: Epic, d: DrainStatus) =>
    keys(
      build({
        epic: e,
        drain: d,
        summary: { status: e.run.status, merged: 0, total: 0 },
        issueUrl: PARENT_URL,
      }),
    );

  const states: [string, Epic, DrainStatus][] = [
    ["running", epic(), drain()],
    ["paused", epic({ status: "paused" }), drain()],
    [
      "queued",
      epic({ status: "idle" }),
      drain({ epicParent: 20, runSummary: summary({ leadingEpic: 20, queued: [10] }) }),
    ],
    ["awaiting", epic({ mode: "attended" }), drain({ reason: "awaiting_approval" })],
    [
      "stopped",
      epic({ status: "idle" }),
      drain({ epicParent: null, runSummary: summary({ leadingEpic: null }) }),
    ],
  ];
  it.each(states)("%s", (_, e, d) => {
    expect(repos(e, d)).toEqual(herd(e, d));
  });

  it("a markdown epic whose children carry no URL: both open the parent from parentUrl", () => {
    const e = epic({}, { source: "markdown", parentUrl: PARENT_URL, children: [child(11, "")] });
    expect(herd(e, drain())).toContain("github");
    expect(repos(e, drain())).toEqual(herd(e, drain()));
    for (const extra of [
      {},
      { summary: { status: "running" as const, merged: 0, total: 1 }, issueUrl: PARENT_URL },
    ]) {
      const openForge = vi.fn();
      find(build({ epic: e, actions: actions({ openForge }), ...extra }), "github")!.onselect();
      expect(openForge).toHaveBeenCalledWith(PARENT_URL);
    }
  });

  it("no parentUrl and no child URL: both leave GitHub out, the row's URL notwithstanding", () => {
    const e = epic({}, { source: "markdown", children: [child(11, "")] });
    expect(herd(e, drain())).not.toContain("github");
    expect(repos(e, drain())).toEqual(herd(e, drain()));
  });
});

describe("epicAskQuestion", () => {
  it("asks about the epic in its repo", () => {
    expect(epicAskQuestion("/home/me/shepherd", 3829)).toBe(
      m.operator_assistant_ask_epic({ number: 3829, repo: "shepherd" }),
    );
  });
});
