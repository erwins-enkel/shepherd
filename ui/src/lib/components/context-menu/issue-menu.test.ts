import { describe, expect, it, vi } from "vitest";
import type { Steer } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { issueAskQuestion, issueMenuModel, type IssueMenuActions } from "./issue-menu";
import { visibleGroups } from "./model";

const steer = (id: string, label: string, emoji?: string): Steer => ({
  id,
  label,
  text: `run ${label}`,
  inSteerBar: false,
  onIssues: true,
  ...(emoji ? { emoji } : {}),
});

const actions = (over: Partial<IssueMenuActions> = {}): IssueMenuActions => ({
  ask: vi.fn(),
  details: vi.fn(),
  steer: vi.fn(),
  openSession: vi.fn(),
  openForge: vi.fn(),
  ...over,
});

function build(over: Partial<Parameters<typeof issueMenuModel>[0]> = {}) {
  return issueMenuModel({
    issue: { number: 3842, title: "Fix the thing", url: "https://github.com/o/r/issues/3842" },
    age: "40 minutes ago",
    steers: [steer("s1", "Fix", "🔧"), steer("s2", "Plan")],
    canSteer: true,
    session: null,
    actions: actions(),
    ...over,
  });
}

/** Rendered blocks as [group key, item keys]. */
const blocks = (model: ReturnType<typeof build>) =>
  visibleGroups(model).map((g) => [g.key, g.items.map((i) => i.key)]);

describe("issueMenuModel", () => {
  it("lists the context line and the blocks in the epic's order", () => {
    const model = build({ session: { id: "sess-1", desig: "TASK-0412" } });
    expect(model.head).toEqual({
      id: "#3842",
      kind: m.ctxmenu_kind_issue(),
      state: { label: m.issuelist_running(), tone: "running" },
      title: "Fix the thing",
    });
    expect(blocks(model)).toEqual([
      ["understand", ["ask", "details"]],
      ["steer", ["steer:s1", "steer:s2"]],
      ["open", ["session", "github"]],
    ]);
    expect(model.groups[1]!.heading).toBe(m.ctxmenu_group_start_task());
    expect(model.danger).toBeUndefined();
  });

  it("an issue without a live session reads as open with its age", () => {
    const model = build();
    expect(model.head.state).toEqual({
      label: m.ctxmenu_state_open({ age: "40 minutes ago" }),
      tone: "idle",
    });
    expect(blocks(model).at(-1)).toEqual(["open", ["github"]]);
  });

  it("the session item names the task ID in mono and opens it", () => {
    const openSession = vi.fn();
    const model = build({
      session: { id: "sess-1", desig: "TASK-0412" },
      actions: actions({ openSession }),
    });
    const item = model.groups[2]!.items[0]!;
    expect(item).toMatchObject({
      icon: "⧉",
      label: m.ctxmenu_open_session(),
      note: "TASK-0412",
      noteMono: true,
    });
    item.onselect();
    expect(openSession).toHaveBeenCalledTimes(1);
  });

  it("steer items keep their own emoji and inject that steer", () => {
    const steerFn = vi.fn();
    const model = build({ actions: actions({ steer: steerFn }) });
    const [fix, plan] = model.groups[1]!.items;
    expect(fix).toMatchObject({
      icon: "🔧",
      label: "Fix",
      title: "run Fix",
      ariaLabel: m.issuemenu_inject_aria({ label: "Fix" }),
    });
    expect(plan!.icon).toBe("▷");
    fix!.onselect();
    expect(steerFn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "s1" }));
  });

  it("leaves out what doesn't fit instead of greying it out", () => {
    const model = build({
      canSteer: false,
      session: { id: "sess-1", desig: "TASK-0412" },
      actions: actions({ ask: undefined, openSession: undefined }),
      issue: { number: 7, title: "No URL", url: "javascript:alert(1)" },
    });
    expect(blocks(model)).toEqual([["understand", ["details"]]]);
  });

  it("no steers → no steer group, not even its heading", () => {
    expect(blocks(build({ steers: [] })).map(([k]) => k)).toEqual(["understand", "open"]);
  });

  it("an epic parent's chip reads Epic, in amber", () => {
    expect(build({ epic: true }).head).toMatchObject({ kind: m.ctxmenu_kind_epic(), accent: true });
    expect(build({}).head.accent).toBeFalsy();
  });
});

describe("issueAskQuestion", () => {
  it("asks about the issue in its repo", () => {
    expect(issueAskQuestion("/home/me/shepherd", 3842, false)).toBe(
      m.operator_assistant_ask_issue({ number: 3842, repo: "shepherd" }),
    );
  });

  it("asks whether the session is stuck only when one runs", () => {
    expect(issueAskQuestion("/home/me/shepherd", 3842, true)).toBe(
      m.operator_assistant_ask_issue_running({ number: 3842, repo: "shepherd" }),
    );
  });
});
