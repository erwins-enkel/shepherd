import { describe, expect, it } from "vitest";
import { menuNavIndex, visibleGroups, type CtxItem, type CtxModel } from "./model";

const item = (key: string): CtxItem => ({ key, icon: "·", label: key, onselect: () => {} });

function model(over: Partial<CtxModel> = {}): CtxModel {
  return {
    head: { id: "#1", kind: "Issue", state: { label: "open", tone: "idle" }, title: "T" },
    groups: [],
    ...over,
  };
}

describe("visibleGroups", () => {
  it("drops empty groups and keeps the order", () => {
    const m = model({
      groups: [
        { key: "understand", items: [item("ask")] },
        { key: "steer", heading: "Start as task", items: [] },
        { key: "open", items: [item("github")] },
      ],
    });
    expect(visibleGroups(m).map((g) => g.key)).toEqual(["understand", "open"]);
  });

  it("appends the danger block last, only when it has items", () => {
    const groups = [{ key: "open", items: [item("github")] }];
    expect(visibleGroups(model({ groups, danger: [] })).map((g) => g.key)).toEqual(["open"]);
    expect(
      visibleGroups(model({ groups, danger: [item("end")] })).map((g) => [g.key, g.danger]),
    ).toEqual([
      ["open", undefined],
      ["danger", true],
    ]);
  });
});

describe("menuNavIndex", () => {
  it("arrows wrap around", () => {
    expect(menuNavIndex("ArrowDown", false, 2, 3)).toBe(0);
    expect(menuNavIndex("ArrowUp", false, 0, 3)).toBe(2);
    expect(menuNavIndex("ArrowDown", false, 0, 3)).toBe(1);
  });

  it("from no focus, ArrowDown goes first and ArrowUp last", () => {
    expect(menuNavIndex("ArrowDown", false, -1, 3)).toBe(0);
    expect(menuNavIndex("ArrowUp", false, -1, 3)).toBe(2);
  });

  it("Home and End jump to the ends", () => {
    expect(menuNavIndex("Home", false, 1, 4)).toBe(0);
    expect(menuNavIndex("End", false, 1, 4)).toBe(3);
  });

  it("Tab and Shift+Tab rotate like the arrows", () => {
    expect(menuNavIndex("Tab", false, 3, 4)).toBe(0);
    expect(menuNavIndex("Tab", true, 0, 4)).toBe(3);
  });

  it("other keys and empty menus are not navigation", () => {
    expect(menuNavIndex("a", false, 0, 3)).toBeNull();
    expect(menuNavIndex("ArrowDown", false, -1, 0)).toBeNull();
  });
});
