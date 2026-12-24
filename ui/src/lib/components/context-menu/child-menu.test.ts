import { describe, expect, it, vi } from "vitest";
import type { EpicChild, EpicChildState, GitState, Session, SessionHost } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  childAskQuestion,
  childContextModel,
  childPrLink,
  childPrNumber,
  firstOpenBlocker,
  type ChildMenuActions,
  type ChildMenuInput,
} from "./child-menu";
import { visibleGroups, type CtxModel } from "./model";

const REPO = "/repos/shop";
const PARENT = 3829;
const host = { instanceId: "i-mac", name: "macbook" } as SessionHost;

const child = (number: number, over: Partial<EpicChild> = {}): EpicChild => ({
  number,
  title: `Epic (#${PARENT}): child ${number}`,
  url: `https://github.com/o/shop/issues/${number}`,
  order: number,
  body: "",
  blockedBy: [],
  state: "ready",
  sessionId: null,
  prNumber: null,
  issueClosed: false,
  claimed: false,
  ...over,
});

const session = (id: string, desig: string, repoPath = REPO): Session =>
  ({ id, desig, repoPath, status: "running" }) as Session;
const git = (number: number, url: string) => ({ number, url }) as GitState;

/** A store lookup over these sessions. */
const lookup =
  (...entries: { session: Session; git?: GitState }[]) =>
  (id: string) =>
    entries.find((e) => e.session.id === id) ?? null;

const actions = (over: Partial<ChildMenuActions> = {}): ChildMenuActions => ({
  ask: vi.fn(),
  details: vi.fn(),
  openSession: vi.fn(),
  jump: vi.fn(),
  openUrl: vi.fn(),
  ...over,
});

function build(c: EpicChild, over: Partial<ChildMenuInput> = {}): CtxModel {
  return childContextModel({
    repoPath: REPO,
    parent: PARENT,
    child: c,
    siblings: [c],
    actions: actions(),
    ...over,
  });
}

/** Rendered blocks as [group key, item keys]. */
const blocks = (model: CtxModel) =>
  visibleGroups(model).map((g) => [g.key, g.items.map((i) => i.key)]);
const itemOf = (model: CtxModel, key: string) =>
  visibleGroups(model)
    .flatMap((g) => g.items)
    .find((i) => i.key === key);

describe("childContextModel — one case per state", () => {
  const running = child(3704, { state: "running", sessionId: "s1" });
  const inReview = child(3704, { state: "in-review", sessionId: "s1", prNumber: 4410 });
  const live = lookup({
    session: session("s1", "TASK-0412"),
    git: git(4410, "https://github.com/o/shop/pull/4410"),
  });

  it("merged: done dot, no session, the merged question", () => {
    const c = child(3704, { state: "merged", issueClosed: true });
    const model = build(c);
    expect(model.head).toEqual({
      id: "#3704",
      kind: m.ctxmenu_kind_child({ parent: PARENT }),
      state: { label: m.epic_state_merged(), tone: "merged" },
      title: "child 3704",
    });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["github"]],
    ]);
    expect(model.danger).toBeUndefined();
    expect(childAskQuestion(REPO, PARENT, c)).toBe(
      m.operator_assistant_ask_child_merged({ number: 3704, parent: PARENT, repo: "shop" }),
    );
  });

  it("in review with a PR: review dot, session, PR, the review question", () => {
    const model = build(inReview, { sessionInfo: live });
    expect(model.head.state).toEqual({ label: m.epic_state_in_review(), tone: "review" });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["session", "pr", "github"]],
    ]);
    expect(childAskQuestion(REPO, PARENT, inReview)).toBe(
      m.operator_assistant_ask_child_review({
        pr: 4410,
        number: 3704,
        parent: PARENT,
        repo: "shop",
      }),
    );
  });

  it("in review without a PR number: the running question", () => {
    const c = child(3704, { state: "in-review", claimed: true });
    expect(blocks(build(c))).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["github"]],
    ]);
    expect(childAskQuestion(REPO, PARENT, c)).toBe(
      m.operator_assistant_ask_child_running({ number: 3704, parent: PARENT, repo: "shop" }),
    );
  });

  it("running: running dot, the session with its task ID, the running question", () => {
    const a = actions();
    const model = build(running, { sessionInfo: live, actions: a });
    expect(model.head.state).toEqual({ label: m.epic_state_running(), tone: "running" });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["session", "github"]],
    ]);
    const s = itemOf(model, "session")!;
    expect(s).toMatchObject({ label: m.ctxmenu_open_session(), note: "TASK-0412", noteMono: true });
    s.onselect();
    expect(a.openSession).toHaveBeenCalledExactlyOnceWith("s1");
    expect(childAskQuestion(REPO, PARENT, running)).toBe(
      m.operator_assistant_ask_child_running({ number: 3704, parent: PARENT, repo: "shop" }),
    );
  });

  it("ready: ready dot, the ready question", () => {
    const c = child(3704);
    const model = build(c);
    expect(model.head.state).toEqual({ label: m.epic_state_ready(), tone: "ready" });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["github"]],
    ]);
    expect(childAskQuestion(REPO, PARENT, c)).toBe(
      m.operator_assistant_ask_child_ready({ number: 3704, parent: PARENT, repo: "shop" }),
    );
  });

  it("blocked: muted dot naming the blocker, the jump, the blocked question", () => {
    const blocker = child(3700, { state: "running" });
    const c = child(3704, { state: "blocked", blockedBy: [3700] });
    const a = actions();
    const model = build(c, { siblings: [blocker, c], actions: a });
    expect(model.head.state).toEqual({
      label: m.ctxmenu_state_waiting({ number: 3700 }),
      tone: "next",
    });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["jump", "github"]],
    ]);
    const jump = itemOf(model, "jump")!;
    expect(jump.label).toBe(m.ctxmenu_jump_to({ number: 3700 }));
    jump.onselect();
    expect(a.jump).toHaveBeenCalledExactlyOnceWith(3700);
    expect(childAskQuestion(REPO, PARENT, c)).toBe(
      m.operator_assistant_ask_child_blocked({ number: 3704, parent: PARENT, repo: "shop" }),
    );
  });
});

describe("childContextModel — rules", () => {
  it("never offers a steer block", () => {
    for (const state of ["merged", "in-review", "running", "ready", "blocked"] as const) {
      const keys = visibleGroups(build(child(1, { state }))).map((g) => g.key);
      expect(keys).toEqual(["understand", "open"]);
    }
  });

  it("leaves out what doesn't fit instead of greying it out", () => {
    const c = child(5, { state: "running", sessionId: "s1", url: "not a url" });
    const model = build(c, {
      sessionInfo: lookup({ session: session("s1", "TASK-1") }),
      actions: actions({ ask: undefined, openSession: undefined }),
    });
    expect(blocks(model)).toEqual([["understand", ["details"]]]);
  });

  it("no session item for a session the store doesn't hold", () => {
    const c = child(5, { state: "running", sessionId: "gone" });
    expect(blocks(build(c, { sessionInfo: lookup() }))).toEqual([
      ["understand", ["ask", "details"]],
      ["open", ["github"]],
    ]);
  });

  it("opens a session on another machine, like the row's task chip", () => {
    const c = child(5, { state: "running", elsewhere: { host, sessionId: "s-r", prNumber: null } });
    const a = actions();
    const model = build(c, {
      sessionInfo: lookup({ session: session("s-r", "TASK-42") }),
      actions: a,
    });
    expect(itemOf(model, "session")!.note).toBe("TASK-42");
    itemOf(model, "session")!.onselect();
    expect(a.openSession).toHaveBeenCalledExactlyOnceWith("s-r");
  });

  it("the jump only for a blocked child, and only when the host can select the blocker", () => {
    const blocker = child(3, { state: "running" });
    const blocked = child(5, { state: "blocked", blockedBy: [3] });
    expect(itemOf(build(blocked, { siblings: [blocker, blocked] }), "jump")).toBeDefined();
    expect(
      itemOf(
        build(blocked, { siblings: [blocker, blocked], actions: actions({ jump: undefined }) }),
        "jump",
      ),
    ).toBeUndefined();
    const ready = child(5, { blockedBy: [3] });
    expect(
      itemOf(build(ready, { siblings: [{ ...blocker, state: "merged" }, ready] }), "jump"),
    ).toBeUndefined();
  });

  it("names and jumps to the first open blocker in list order, not dependency order", () => {
    const a = child(10, { order: 1, state: "running" });
    const b = child(11, { order: 2, state: "ready" });
    const c = child(12, { order: 3, state: "blocked", blockedBy: [11, 10] });
    const acts = actions();
    const model = build(c, { siblings: [b, c, a], actions: acts });
    expect(model.head.state.label).toBe(m.ctxmenu_state_waiting({ number: 10 }));
    const jump = itemOf(model, "jump")!;
    expect(jump.label).toBe(m.ctxmenu_jump_to({ number: 10 }));
    jump.onselect();
    expect(acts.jump).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("a blocked child whose blockers all landed reads plain blocked, without a jump", () => {
    const blocker = child(3, { state: "merged" });
    const c = child(5, { state: "blocked", blockedBy: [3] });
    const model = build(c, { siblings: [blocker, c] });
    expect(model.head.state).toEqual({ label: m.epic_state_blocked(), tone: "waiting" });
    expect(itemOf(model, "jump")).toBeUndefined();
  });

  it("the title drops the epic prefix, as on the row", () => {
    expect(build(child(5)).head.title).toBe("child 5");
  });

  it("GitHub opens the child's issue", () => {
    const a = actions();
    itemOf(build(child(5), { actions: a }), "github")!.onselect();
    expect(a.openUrl).toHaveBeenCalledExactlyOnceWith("https://github.com/o/shop/issues/5");
  });

  it("a child that is itself an epic keeps that epic's Diagnose and Import structure", () => {
    const a = actions({ diagnose: vi.fn(), importStructure: vi.fn() });
    const model = build(child(5), { actions: a });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details", "diagnose"]],
      ["epic", ["import"]],
      ["open", ["github"]],
    ]);
    expect(itemOf(model, "diagnose")!.label).toBe(m.epic_diag_open());
    expect(itemOf(model, "import")!.label).toBe(m.epic_import());
    itemOf(model, "diagnose")!.onselect();
    itemOf(model, "import")!.onselect();
    expect(a.diagnose).toHaveBeenCalledOnce();
    expect(a.importStructure).toHaveBeenCalledOnce();
    // Diagnose alone (not importable): no import block.
    expect(blocks(build(child(5), { actions: actions({ diagnose: vi.fn() }) }))).toEqual([
      ["understand", ["ask", "details", "diagnose"]],
      ["open", ["github"]],
    ]);
  });
});

describe("firstOpenBlocker", () => {
  const sib = (number: number, order: number, state: EpicChildState) =>
    child(number, { order, state });

  it("takes the open sibling listed first", () => {
    const siblings = [sib(1, 1, "merged"), sib(2, 2, "running"), sib(3, 3, "ready")];
    expect(firstOpenBlocker({ blockedBy: [3, 1, 2] }, siblings)).toBe(2);
  });

  it("a blocker outside the epic counts only without an open sibling one", () => {
    const siblings = [sib(1, 1, "running")];
    expect(firstOpenBlocker({ blockedBy: [99, 1] }, siblings)).toBe(1);
    expect(firstOpenBlocker({ blockedBy: [99] }, siblings)).toBe(99);
  });

  it("null when every blocker landed", () => {
    expect(firstOpenBlocker({ blockedBy: [1] }, [sib(1, 1, "merged")])).toBeNull();
  });
});

describe("childPrNumber", () => {
  it("prefers the session's PR, then the retired one, then the other machine's", () => {
    expect(childPrNumber(child(1, { prNumber: 7, retiredPrNumber: 8 }))).toBe(7);
    expect(
      childPrNumber(
        child(1, { retiredPrNumber: 8, elsewhere: { host, sessionId: null, prNumber: 9 } }),
      ),
    ).toBe(8);
    expect(childPrNumber(child(1, { elsewhere: { host, sessionId: null, prNumber: 9 } }))).toBe(9);
    expect(childPrNumber(child(1))).toBeNull();
  });
});

describe("Open PR — number and destination", () => {
  const LIVE = "https://github.com/o/shop/pull/4410";
  const ROUTED = "https://github.com/o/backend/pull/88";

  /** The PR item's note and the URL it opens, or null without an item. */
  function prItem(c: EpicChild, sessionInfo?: ChildMenuInput["sessionInfo"]) {
    const a = actions();
    const pr = itemOf(build(c, { sessionInfo, actions: a }), "pr");
    if (!pr) return null;
    pr.onselect();
    return { note: pr.note, noteMono: pr.noteMono, url: vi.mocked(a.openUrl).mock.calls[0]![0] };
  }

  it("a session's PR opens the session's live URL", () => {
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 4410 });
    expect(prItem(c, lookup({ session: session("s1", "T"), git: git(4410, LIVE) }))).toEqual({
      note: "#4410",
      noteMono: true,
      url: LIVE,
    });
  });

  it("a routed session's PR opens in its target repo", () => {
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 88 });
    const routed = lookup({ session: session("s1", "T", "/repos/backend"), git: git(88, ROUTED) });
    expect(prItem(c, routed)).toEqual({ note: "#88", noteMono: true, url: ROUTED });
  });

  it("a live URL of another PR is not used; the epic repo's issue URL stands in", () => {
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 4410 });
    const other = lookup({
      session: session("s1", "T"),
      git: git(4999, "https://github.com/o/shop/pull/4999"),
    });
    expect(prItem(c, other)).toEqual({
      note: "#4410",
      noteMono: true,
      url: "https://github.com/o/shop/issues/4410",
    });
  });

  it("a session in the epic's repo without a live URL: the issue URL with the PR number", () => {
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 4410 });
    expect(prItem(c, lookup({ session: session("s1", "T") }))?.url).toBe(
      "https://github.com/o/shop/issues/4410",
    );
  });

  it("a routed session without a matching live URL, or an unknown session: no PR item", () => {
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 88 });
    expect(prItem(c, lookup({ session: session("s1", "T", "/repos/backend") }))).toBeNull();
    expect(
      prItem(c, lookup({ session: session("s1", "T", "/repos/backend"), git: git(87, ROUTED) })),
    ).toBeNull();
    expect(prItem(c, lookup())).toBeNull();
    expect(prItem(c)).toBeNull();
  });

  it("the retired PR opens in the epic's repo", () => {
    const c = child(5, { state: "in-review", retiredPrNumber: 4300 });
    expect(prItem(c)).toEqual({
      note: "#4300",
      noteMono: true,
      url: "https://github.com/o/shop/issues/4300",
    });
  });

  it("the other machine's PR goes through its mirrored session", () => {
    const c = child(5, {
      state: "in-review",
      elsewhere: { host, sessionId: "s-r", prNumber: 4410 },
    });
    expect(prItem(c, lookup({ session: session("s-r", "T"), git: git(4410, LIVE) }))?.url).toBe(
      LIVE,
    );
    expect(prItem(c, lookup({ session: session("s-r", "T") }))?.url).toBe(
      "https://github.com/o/shop/issues/4410",
    );
    expect(prItem(c, lookup())).toBeNull();
  });

  it("never offers a non-HTTP(S) URL", () => {
    for (const url of ["ftp://github.com/o/shop/issues/5", "javascript:alert(1)//5"]) {
      const same = child(5, { state: "in-review", sessionId: "s1", prNumber: 4410, url });
      expect(prItem(same, lookup({ session: session("s1", "T") }))).toBeNull();
      expect(
        childPrLink(child(5, { state: "in-review", retiredPrNumber: 4300, url }), REPO),
      ).toBeNull();
    }
    const c = child(5, { state: "in-review", sessionId: "s1", prNumber: 4410, url: "ftp://x/5" });
    const unsafe = lookup({ session: session("s1", "T"), git: git(4410, "javascript:alert(1)") });
    expect(prItem(c, unsafe)).toBeNull();
  });

  it("the review question keeps the known PR number when no link resolves", () => {
    const routed = child(5, { state: "in-review", sessionId: "s1", prNumber: 88 });
    const routedLookup = lookup({
      session: session("s1", "T", "/repos/backend"),
      git: git(88, ROUTED),
    });
    expect(prItem(routed, routedLookup)?.url).toBe(ROUTED);
    const unknown = child(5, { state: "in-review", sessionId: "s1", prNumber: 89 });
    expect(prItem(unknown, lookup())).toBeNull();
    const rejected = child(5, { state: "in-review", retiredPrNumber: 90, url: "ftp://x/5" });
    expect(prItem(rejected)).toBeNull();
    for (const [c, pr] of [
      [routed, 88],
      [unknown, 89],
      [rejected, 90],
    ] as const) {
      expect(childAskQuestion(REPO, PARENT, c)).toBe(
        m.operator_assistant_ask_child_review({ pr, number: 5, parent: PARENT, repo: "shop" }),
      );
    }
  });
});
