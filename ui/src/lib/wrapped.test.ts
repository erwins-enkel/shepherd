import { afterEach, describe, expect, it } from "vitest";
import { buildWrappedDemo } from "./demo/seed-wrapped";
import { overwriteGetLocale } from "./paraglide/runtime";
import type { Wrapped } from "./types";
import {
  bigCount,
  defaultWrappedYear,
  minutesRange,
  offeredWrappedYear,
  partialRange,
  percent,
  wrappedCards,
  wrappedKeyTarget,
} from "./wrapped";
import { wrappedCopy } from "./components/wrapped/copy";

const full = buildWrappedDemo(2025);
const nothing: Wrapped = {
  year: 2025,
  tasks: null,
  tokens: null,
  busiest: null,
  night: null,
  reviews: null,
  speed: null,
  bleat: null,
  blackSheep: null,
  streak: null,
  epics: null,
  type: null,
};

afterEach(() => overwriteGetLocale(() => "en"));

describe("wrappedCards", () => {
  it("shows all 11 cards when every section has data", () => {
    expect(wrappedCards(full)).toHaveLength(11);
  });
  it("skips sections without data and keeps the order", () => {
    expect(wrappedCards({ ...nothing, streak: full.streak, night: full.night })).toEqual([
      "cover",
      "night",
      "streak",
      "finale",
    ]);
  });
  it("shows nothing at all without a data card, even with an epic count", () => {
    expect(wrappedCards(nothing)).toEqual([]);
    expect(wrappedCards({ ...nothing, epics: full.epics })).toEqual([]);
  });
});

describe("season", () => {
  const on = (y: number, month: number, d: number) => new Date(y, month - 1, d, 12);
  it("offers the ending year in December and the ended one in January", () => {
    expect(offeredWrappedYear(on(2026, 11, 30))).toBeNull();
    expect(offeredWrappedYear(on(2026, 12, 1))).toBe(2026);
    expect(offeredWrappedYear(on(2027, 1, 31))).toBe(2026);
    expect(offeredWrappedYear(on(2027, 2, 1))).toBeNull();
  });
  it("opens the current year by default, except in January", () => {
    expect(defaultWrappedYear(on(2027, 1, 1))).toBe(2026);
    expect(defaultWrappedYear(on(2027, 6, 1))).toBe(2027);
  });
});

describe("wrappedKeyTarget", () => {
  it("moves within the story, stops at both ends and leaves on Escape", () => {
    expect(wrappedKeyTarget("ArrowRight", 0, 3)).toBe(1);
    expect(wrappedKeyTarget("ArrowRight", 2, 3)).toBe(2);
    expect(wrappedKeyTarget("ArrowLeft", 2, 3)).toBe(1);
    expect(wrappedKeyTarget("ArrowLeft", 0, 3)).toBe(0);
    expect(wrappedKeyTarget("Escape", 1, 3)).toBeNull();
    expect(wrappedKeyTarget("a", 1, 3)).toBeUndefined();
  });
});

describe("formatting", () => {
  it("reads a merge bucket in the unit that fits", () => {
    const range = (fromMinutes: number, toMinutes: number | null) =>
      minutesRange({ fromMinutes, toMinutes });
    expect(range(0, 5)).toBe("under 5 min");
    expect(range(30, 40)).toBe("30–40 min");
    expect(range(90, 120)).toBe("90–120 min");
    expect(range(120, 180)).toBe("2–3 h");
    expect(range(720, 1440)).toBe("12–24 h");
    expect(range(1440, 2880)).toBe("1–2 days");
    expect(range(10080, null)).toBe("over 7 days");
  });
  it("mentions the period only when it isn't the whole year", () => {
    expect(partialRange({ from: "2025-01-01", to: "2025-12-31", full: true })).toBeNull();
    const text = partialRange({ from: "2025-06-13", to: "2025-12-31", full: false });
    expect(text).toMatch(/Jun 13.*Dec 31, 2025/);
  });
  it("follows the locale", () => {
    expect(bigCount(12_340_000_000)).toEqual({ value: "12.3", unit: "billion" });
    expect(bigCount(940)).toEqual({ value: "940", unit: "" });
    expect(percent(0.964)).toBe("96.4%");
    overwriteGetLocale(() => "de");
    expect(bigCount(12_340_000_000)).toEqual({ value: "12,3", unit: "Milliarden" });
  });
});

describe("wrappedCopy", () => {
  it("has copy for every listed card in both locales", () => {
    for (const locale of ["en", "de"] as const) {
      overwriteGetLocale(() => locale);
      for (const id of wrappedCards(full)) expect(wrappedCopy(id, full)?.title).toBeTruthy();
    }
  });
  it("leaves out what is unknown instead of showing a zero", () => {
    const w: Wrapped = {
      ...full,
      busiest: { ...full.busiest!, merged: null },
      speed: { ...full.speed!, firstTry: null },
      reviews: { ...full.reviews!, sentBack: null },
    };
    expect(wrappedCopy("busiest", w)?.lines[0]).toBe("17 sessions in one day.");
    expect(wrappedCopy("speed", w)?.lines[1]).toBe("498 fleeces have come off.");
    expect(wrappedCopy("reviews", w)?.lines).toHaveLength(1);
  });
  it("gives the stampede's pace only when it is a pace", () => {
    const pace = (sessions: number) =>
      wrappedCopy("busiest", { ...full, busiest: { ...full.busiest!, sessions, merged: null } })
        ?.lines[0];
    expect(pace(144)).toContain("one every 10 minutes");
    expect(pace(5)).toBe("5 sessions in one day.");
  });
  it("draws only the months the count covers", () => {
    const period = { from: "2025-06-13", to: "2025-09-20", full: false };
    const byMonth = [0, 0, 0, 0, 0, 2, 40, 41, 3, 0, 0, 0];
    const copy = wrappedCopy("tasks", { ...full, tasks: { ...full.tasks!, period, byMonth } });
    expect(copy?.bars?.bars.map((b) => b.label)).toEqual(["Jun", "Jul", "Aug", "Sep"]);
    expect(copy?.notes[1]).toMatch(/Jun 13.*Sep 20, 2025/);
  });
  it("names a quiet month only when it was whole and really quiet", () => {
    const lines = (byMonth: number[], from = "2025-01-01") => {
      const period = { from, to: "2025-12-31", full: false };
      return wrappedCopy("tasks", { ...full, tasks: { ...full.tasks!, period, byMonth } })
        ?.lines[0];
    };
    expect(lines([9, 9, 9, 9, 9, 9, 9, 2, 9, 9, 9, 12])).toContain("August was mostly out");
    expect(lines([9, 9, 9, 9, 9, 9, 9, 7, 9, 9, 9, 12])).not.toContain("out to pasture");
    // June is low because counting started on the 28th.
    expect(lines([0, 0, 0, 0, 0, 1, 9, 9, 9, 9, 9, 12], "2025-06-28")).not.toContain("pasture");
  });
  it("states a second period when verdicts or CI results cover other days", () => {
    const period = { from: "2025-08-01", to: "2025-12-31", full: false };
    const w: Wrapped = {
      ...full,
      speed: { ...full.speed!, firstTry: { period, share: 0.5 } },
      reviews: { ...full.reviews!, sentBack: { period, share: 0.5 } },
    };
    for (const id of ["speed", "reviews"] as const) {
      expect(wrappedCopy(id, full)?.notes).toHaveLength(1);
      expect(wrappedCopy(id, w)?.notes[1]).toContain("Aug 1");
    }
  });
  it("says on every card built on archived usage that Codex tasks are missing", () => {
    for (const id of ["tasks", "tokens", "busiest", "night", "streak", "finale"] as const)
      expect(wrappedCopy(id, full)?.notes.join(" "), id).toContain("Codex");
    expect(wrappedCopy("finale", { ...full, tasks: null })?.notes).toEqual([]);
    // Its merges do include Codex tasks.
    expect(wrappedCopy("busiest", full)?.notes[0]).toMatch(/^Sessions:/);
  });
  it("shows a measured zero of thank-yous", () => {
    const w = { ...full, bleat: { ...full.bleat!, thanks: 0 } };
    expect(wrappedCopy("bleat", w)?.rows?.at(-1)).toEqual({ label: "thank ewe", value: "0" });
  });
  it("lists only the finale stats that exist, and closes without a type", () => {
    const copy = wrappedCopy("finale", { ...full, epics: null, tasks: null, type: null })!;
    expect(copy.stats).toHaveLength(1);
    expect(copy.figure).toBeUndefined();
    expect(copy.title).toContain("wrap");
  });
});
