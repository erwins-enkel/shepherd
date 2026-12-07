import { describe, it, expect, vi } from "vitest";
import { m } from "#lib/paraglide/messages.js";
import {
  sessionContextModel,
  sessionMenuState,
  type SessionMenuActions,
  type SessionMenuInput,
} from "./session-menu";
import { visibleGroups, type CtxModel } from "./model";

const ALL: (keyof SessionMenuActions)[] = [
  "ask",
  "merge",
  "ready",
  "stop",
  "resume",
  "amend",
  "rename",
  "shelve",
  "relaunch",
  "relaunchTrusted",
  "relaunchElsewhere",
  "variant",
  "replace",
  "promoteDb",
  "bringBack",
  "jump",
  "cleanTerminal",
  "repoSettings",
  "openPr",
  "decommission",
];

function actions(keys: (keyof SessionMenuActions)[]): SessionMenuActions {
  return Object.fromEntries(keys.map((k) => [k, vi.fn()]));
}

function input(over: Partial<SessionMenuInput> = {}): SessionMenuInput {
  return {
    desig: "TASK-0412",
    title: "Fix the poller",
    state: { label: "working", tone: "running" },
    issueNumber: 3829,
    prNumber: 4120,
    repoName: "murmur",
    actions: actions(ALL),
    ...over,
  };
}

/** Each rendered group as `heading: [keys]`, in order. */
const layout = (model: CtxModel) =>
  visibleGroups(model).map((g) => [
    g.danger ? "danger" : (g.heading ?? g.key),
    g.items.map((i) => i.key),
  ]);
const find = (model: CtxModel, key: string) =>
  visibleGroups(model)
    .flatMap((g) => g.items)
    .find((i) => i.key === key);

describe("sessionContextModel", () => {
  it("orders every item into understand → PR → Agent → Relaunch → Database → Archive → open → danger", () => {
    expect(layout(sessionContextModel(input()))).toEqual([
      ["understand", ["ask"]],
      [m.ctxmenu_group_pr(), ["merge", "ready"]],
      [m.ctxmenu_group_agent(), ["stop", "resume", "amend", "rename", "shelve"]],
      [
        m.ctxmenu_group_relaunch(),
        ["relaunch", "relaunch-trusted", "relaunch-elsewhere", "variant", "replace"],
      ],
      [m.ctxmenu_group_database(), ["promote-db"]],
      [m.ctxmenu_group_archive(), ["bring-back"]],
      ["open", ["jump", "clean-terminal", "repo-settings", "pr"]],
      ["danger", ["decommission"]],
    ]);
  });

  it("an absent action has no item, and an emptied group drops whole", () => {
    const model = sessionContextModel(input({ actions: actions(["resume", "decommission"]) }));
    expect(layout(model)).toEqual([
      [m.ctxmenu_group_agent(), ["resume"]],
      ["danger", ["decommission"]],
    ]);
  });

  it("the context line: task ID, SESSION, state, title", () => {
    const model = sessionContextModel(input());
    expect(model.head).toEqual({
      id: "TASK-0412",
      kind: m.ctxmenu_kind_session(),
      state: { label: "working", tone: "running" },
      title: "Fix the poller",
    });
  });

  it("each handler is the action it names", () => {
    const acts = actions(ALL);
    const model = sessionContextModel(input({ actions: acts }));
    for (const g of visibleGroups(model)) for (const i of g.items) i.onselect();
    for (const k of ALL) expect(acts[k], k).toHaveBeenCalledOnce();
  });

  it("relaunch, relaunch as trusted, promote DB and bring back take a second click", () => {
    const model = sessionContextModel(input());
    expect(find(model, "relaunch")?.confirm).toBe(m.cardmenu_relaunch_confirm());
    expect(find(model, "relaunch-trusted")?.confirm).toBe(m.cardmenu_relaunch_trusted_confirm());
    expect(find(model, "promote-db")?.confirm).toBe(m.cardmenu_promote_db_confirm());
    expect(find(model, "bring-back")?.confirm).toBe(m.donerecap_bringback_confirm());
    const armed = visibleGroups(model)
      .flatMap((g) => g.items)
      .filter((i) => i.confirm !== undefined)
      .map((i) => i.key);
    expect(armed).toEqual(["relaunch", "relaunch-trusted", "promote-db", "bring-back"]);
  });

  it("Mark ready is a checkbox: ✓ when ready, ☐ when not", () => {
    const off = find(sessionContextModel(input({ ready: false })), "ready")!;
    expect(off).toMatchObject({ checked: false, icon: "☐", title: m.gitrail_ready_off_title() });
    const on = find(sessionContextModel(input({ ready: true })), "ready")!;
    expect(on).toMatchObject({ checked: true, icon: "✓", title: m.gitrail_ready_on_title() });
  });

  it("Shelve reads Unshelve on a shelved session", () => {
    expect(find(sessionContextModel(input()), "shelve")?.label).toBe(m.cardmenu_shelve());
    const shelved = find(sessionContextModel(input({ shelved: true })), "shelve")!;
    expect(shelved).toMatchObject({ label: m.cardmenu_unshelve(), icon: "⤒" });
  });

  it("Stop notes Esc; Go to names the issue; Open PR notes its number", () => {
    const model = sessionContextModel(input());
    expect(find(model, "stop")).toMatchObject({ note: m.ctxmenu_key_esc() });
    expect(find(model, "jump")?.label).toBe(m.ctxmenu_jump_to({ number: 3829 }));
    expect(find(model, "pr")).toMatchObject({ note: "#4120", noteMono: true });
  });

  it("no issue → no Go to; no PR → no Open PR, whatever the host wired", () => {
    const model = sessionContextModel(input({ issueNumber: null, prNumber: null }));
    expect(find(model, "jump")).toBeUndefined();
    expect(find(model, "pr")).toBeUndefined();
  });

  it("Repo settings notes the repo and carries its short status and hints as lines", () => {
    const model = sessionContextModel(
      input({ repoStatus: { line: "review · codex · manual", hints: ["No PR CI", "Halted"] } }),
    );
    expect(find(model, "repo-settings")).toMatchObject({
      note: "murmur",
      noteMono: true,
      lines: [
        { key: "status", text: "review · codex · manual" },
        { key: "hint-0", text: "No PR CI", warn: true },
        { key: "hint-1", text: "Halted", warn: true },
      ],
    });
    const loading = sessionContextModel(input({ repoStatus: { line: "", hints: [] } }));
    expect(find(loading, "repo-settings")?.lines).toEqual([]);
  });

  it("another machine: stop, decommission and a closing line naming it", () => {
    const model = sessionContextModel(
      input({ host: "mac-mini", actions: actions(["stop", "decommission"]) }),
    );
    expect(layout(model)).toEqual([
      [m.ctxmenu_group_agent(), ["stop"]],
      ["danger", ["decommission"]],
    ]);
    expect(model.foot).toBe(m.ctxmenu_session_remote_more({ host: "mac-mini" }));
    expect(sessionContextModel(input()).foot).toBeUndefined();
  });
});

describe("sessionMenuState", () => {
  const NOW = 1_000_000_000;
  const at = (over: Partial<Parameters<typeof sessionMenuState>[0]>) =>
    sessionMenuState({
      status: "idle",
      readyToMerge: false,
      idleSince: NOW - (3 * 60 + 27) * 60_000,
      nowMs: NOW,
      ...over,
    });

  it("reads working, PR ready, blocked, waiting, resting with its time, and done", () => {
    expect(at({ status: "running" })).toEqual({
      label: m.ctxmenu_state_working(),
      tone: "running",
    });
    expect(at({ readyToMerge: true })).toEqual({
      label: m.ctxmenu_state_pr_ready(),
      tone: "ready",
    });
    expect(at({ status: "blocked" })).toEqual({
      label: m.ctxmenu_state_blocked(),
      tone: "blocked",
    });
    expect(at({ status: "done" })).toEqual({
      label: m.ctxmenu_state_session_waiting(),
      tone: "done",
    });
    expect(at({})).toEqual({ label: m.ctxmenu_state_resting({ time: "3h 27m" }), tone: "idle" });
    expect(at({ status: "archived", readyToMerge: true })).toEqual({
      label: m.ctxmenu_state_finished(),
      tone: "done",
    });
  });

  it("a working session reads working even when marked ready", () => {
    expect(at({ status: "running", readyToMerge: true }).tone).toBe("running");
  });

  it("another machine's name follows the state", () => {
    expect(at({ status: "running", host: "mac-mini" })).toEqual({
      label: m.ctxmenu_state_on_host({ state: m.ctxmenu_state_working(), host: "mac-mini" }),
      tone: "running",
    });
  });
});
