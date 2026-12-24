import { describe, expect, it } from "vitest";
import type { EpicChild, SessionStatus } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { EPIC_TONE_HUE, epicTone, epicToneLabel } from "./epic-tone";
import { STAGE_HUE } from "./components/herd-flow/labels";

function child(number: number, state: EpicChild["state"], blockedBy: number[] = []): EpicChild {
  return {
    number,
    title: `c${number}`,
    url: "u",
    order: number,
    body: "",
    blockedBy,
    state,
    sessionId: `s${number}`,
    prNumber: null,
    issueClosed: false,
    claimed: false,
  };
}

const EPIC = [
  child(1, "merged"),
  child(2, "running", [1]),
  child(3, "in-review", [1]),
  child(4, "ready", [1]),
  child(5, "blocked", [1, 2, 3]),
  child(6, "blocked", [2, 5]),
];
const tone = (n: number, info?: Parameters<typeof epicTone>[2]) =>
  epicTone(
    EPIC.find((c) => c.number === n)!,
    EPIC,
    info,
  );
const status = (s: SessionStatus, displayStatus?: SessionStatus) => () => ({
  session: { status: s },
  displayStatus,
});

describe("epicTone", () => {
  it("gives each standing its own tone", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => tone(n))).toEqual([
      "merged",
      "running",
      "review",
      "ready",
      "next",
      "waiting",
    ]);
  });

  it("a stopped session needs the operator, unless the herd renders it as working again", () => {
    expect(tone(2, status("blocked"))).toBe("stuck");
    expect(tone(3, status("blocked"))).toBe("stuck");
    expect(tone(2, status("blocked", "running"))).toBe("running");
    expect(tone(1, status("blocked"))).toBe("merged");
  });

  it("a blocker outside the epic is never known to be in flight", () => {
    expect(epicTone(child(7, "blocked", [2, 999]), EPIC)).toBe("waiting");
  });
});

describe("epicToneLabel", () => {
  it("names only the blockers still open", () => {
    expect(epicToneLabel(EPIC[4], EPIC)).toBe(m.epic_state_waits_on({ deps: "#2, #3" }));
    expect(epicToneLabel(child(7, "blocked", [1]), EPIC)).toBe(m.epic_state_blocked());
    expect(epicToneLabel(EPIC[1], EPIC, status("blocked"))).toBe(m.epic_state_needs_you());
  });
});

// The two views must not drift apart again.
it("review and merged share the Herd flow's hues; ready's green is no stage's", () => {
  expect(EPIC_TONE_HUE.review).toBe(STAGE_HUE.review);
  expect(EPIC_TONE_HUE.merged).toBe(STAGE_HUE.shipped);
  expect(Object.values(STAGE_HUE)).not.toContain(EPIC_TONE_HUE.ready);
});
