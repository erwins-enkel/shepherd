import { describe, it, expect } from "vitest";
import { autoMergeView, protectedFilesText, waitCodeFor, waitOwner } from "./auto-merge-banner";
import type { AutoMergeStatus, MergeWaitCode } from "./types";

const status = (waiting: AutoMergeStatus["waiting"]): AutoMergeStatus => ({
  repoPath: "/r",
  enabled: true,
  state: null,
  detail: null,
  sessionId: null,
  waiting,
});

const input = (code: MergeWaitCode | null, over: Record<string, unknown> = {}) => ({
  status: status(code ? [{ sessionId: "s1", code }] : []),
  sessionId: "s1",
  criticRunning: false,
  autoAddressOn: false,
  stripTaken: false,
  handedBack: false,
  ...over,
});

describe("waitCodeFor", () => {
  it("finds this session's code and ignores others", () => {
    const st = status([
      { sessionId: "s2", code: "behind" },
      { sessionId: "s1", code: "checks_pending" },
    ]);
    expect(waitCodeFor(st, "s1")).toBe("checks_pending");
    expect(waitCodeFor(st, "s3")).toBeNull();
  });

  it("is null without a status or a waiting list (older server)", () => {
    expect(waitCodeFor(null, "s1")).toBeNull();
    expect(waitCodeFor({ ...status([]), waiting: undefined }, "s1")).toBeNull();
  });
});

describe("waitOwner", () => {
  it.each<MergeWaitCode>([
    "critic_pending",
    "checks_pending",
    "checks_failed",
    "behind",
    "conflict",
    "not_mergeable",
    // #4146: Claude's PR Steward fixes it; nothing for the operator to do.
    "steward_watching",
  ])("%s is Shepherd's", (code) => expect(waitOwner(code, false)).toBe("shepherd"));

  it.each<MergeWaitCode>([
    "critic_error",
    "rebase_cap",
    "merge_backoff",
    "manual_steps",
    "stacked",
    "protected_paths",
    "signoff",
    "protection_blocked",
    "approval_pending",
    // #4146: behind while PR Steward owns it — no one rebases it.
    "steward_behind",
    "no_ci",
    "checks_absent",
  ])("%s needs the operator", (code) => expect(waitOwner(code, true)).toBe("operator"));

  it("critic findings are Shepherd's only under auto-address", () => {
    expect(waitOwner("changes_requested", true)).toBe("shepherd");
    expect(waitOwner("changes_requested", false)).toBe("operator");
  });
});

describe("autoMergeView", () => {
  it("hides and does not dim when the train doesn't hold this PR", () => {
    expect(autoMergeView(input(null))).toEqual({ code: null, show: false, owned: false });
  });

  it("a running critic on a pending verdict owns the PR", () => {
    expect(autoMergeView(input("critic_pending", { criticRunning: true }))).toEqual({
      code: "critic_pending",
      owner: "shepherd",
      show: true,
      owned: true,
    });
  });

  it("a pending verdict with no critic running shows the strip but never dims", () => {
    const v = autoMergeView(input("critic_pending"));
    expect(v.show).toBe(true);
    expect(v.owned).toBe(false);
  });

  it("operator codes show without dimming", () => {
    expect(autoMergeView(input("critic_error"))).toMatchObject({ owner: "operator", owned: false });
  });

  it("an autopilot that handed back makes every hold the operator's — no dim", () => {
    for (const code of ["checks_failed", "behind", "conflict", "critic_pending"] as const) {
      expect(autoMergeView(input(code, { handedBack: true, criticRunning: true }))).toMatchObject({
        owner: "operator",
        owned: false,
      });
    }
    expect(
      autoMergeView(input("changes_requested", { handedBack: true, autoAddressOn: true })),
    ).toMatchObject({ owner: "operator", owned: false });
  });

  it("yields the strip to the review / CI banner but keeps dimming", () => {
    expect(autoMergeView(input("checks_pending", { stripTaken: true }))).toMatchObject({
      show: false,
      owned: true,
    });
  });
});

describe("protectedFilesText (#4587)", () => {
  it("joins up to five files and counts the rest", () => {
    expect(protectedFilesText([".github/a.yml"])).toBe(".github/a.yml");
    expect(protectedFilesText(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e +2");
  });
});
