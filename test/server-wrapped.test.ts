import { expect, test } from "bun:test";
import { EventHub } from "../src/events";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";

function harness() {
  const store = new SessionStore(":memory:");
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
  };
  const app = makeApp(deps);
  return { store, get: (q: string) => app.fetch(new Request(`http://localhost/api/wrapped${q}`)) };
}
const thisYear = new Date().getFullYear();

test("GET /api/wrapped returns the year's sections", async () => {
  const res = await harness().get(`?year=${thisYear}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ year: thisYear, tasks: null, type: null });
});

test("a missing, malformed, ancient or future year is a 400", async () => {
  const { get } = harness();
  for (const q of [
    "",
    "?year=",
    "?year=26",
    "?year=2025x",
    "?year=1999",
    `?year=${thisYear + 1}`,
  ]) {
    const res = await get(q);
    expect([q, res.status]).toEqual([q, 400]);
    expect(await res.json()).toEqual({ error: "invalid year" });
  }
});

test("a failing read is an error, not an empty recap", async () => {
  const { store, get } = harness();
  store.wrapped = () => {
    throw new Error("disk I/O error");
  };
  const res = await get(`?year=${thisYear}`).catch(() => null);
  expect(res?.status ?? 500).toBe(500);
});
