import type { Wrapped } from "#lib/types.js";

/** GET /api/wrapped?year= — the yearly recap, with invented numbers and one partial section, so the
 *  demo shows how a card states the days it covers. */
export function buildWrappedDemo(year: number): Wrapped {
  const period = { from: `${year}-01-01`, to: `${year}-12-31`, full: true };
  const since = (day: string) => ({ from: `${year}-${day}`, to: `${year}-12-31`, full: false });
  const byMonth = [31, 28, 44, 52, 61, 58, 73, 40, 66, 82, 71, 34];
  const byHour = [
    6, 4, 3, 2, 1, 3, 9, 21, 48, 62, 71, 66, 38, 44, 67, 59, 43, 27, 16, 14, 13, 10, 8, 5,
  ];
  const total = byMonth.reduce((a, b) => a + b, 0);
  return {
    year,
    tasks: { period, total, byMonth, repos: 6, activeDays: 241 },
    tokens: { period, total: 3_400_000_000, cacheReadShare: 0.93 },
    busiest: { period, day: `${year}-10-14`, sessions: 17, merged: 12 },
    night: { period, sessions: 16, byHour, peakHour: 10 },
    reviews: {
      period: since("03-02"),
      pr: 512,
      plan: 304,
      sentBack: { period: since("03-02"), share: 0.18 },
    },
    speed: {
      period: since("03-02"),
      merged: 498,
      median: { fromMinutes: 30, toMinutes: 40 },
      firstTry: { period: since("03-02"), share: 0.81 },
    },
    bleat: {
      period: since("04-01"),
      top: { word: "yes", count: 41 },
      runnersUp: [
        { word: "go", count: 25 },
        { word: "done", count: 12 },
        { word: "retry", count: 7 },
      ],
      thanks: 9,
    },
    blackSheep: { period: since("03-02"), desig: "TASK-231", reviews: 11 },
    streak: { period, days: 19, from: `${year}-10-01`, to: `${year}-10-19` },
    epics: { period, landed: 14 },
    type: "sprinter",
  };
}
