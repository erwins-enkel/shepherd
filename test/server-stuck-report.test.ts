import { expect, test } from "bun:test";
import { makeApp } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { StuckReportService, type StuckReportEvent } from "../src/stuck-report";
import type { StuckReport } from "../src/stuck-report-core";

function harness() {
  const store = new SessionStore(":memory:");
  // One operator steer, so the run parks on the helper's result until the test releases it.
  store.addSignal({ repoPath: "/r", sessionId: null, kind: "reply", payload: "yes" });
  const events: StuckReportEvent[] = [];
  let release!: (raw: unknown) => void;
  const result = new Promise<unknown>((r) => (release = r));
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const stuck = new StuckReportService({
    store,
    herdr: { start: async () => ({ terminalId: "t" }), stop: async () => {} } as never,
    env: () => ({ provider: "claude", model: "sonnet", effort: null }) as never,
    intervalDays: () => 7,
    readResult: () => result,
    makeTmpDir: () => "/tmp/stuck-route",
    cleanup: () => {},
    emit: (e) => {
      events.push(e);
      if (!e.running) finished();
    },
  });
  const app = makeApp({
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    stuck,
  });
  return { app, events, release, done };
}

type App = ReturnType<typeof makeApp>;
const get = (app: App) => app.fetch(new Request("http://x/api/stuck/report"));
const run = (app: App) =>
  app.fetch(new Request("http://x/api/stuck/report/run", { method: "POST" }));

test("stuck routes drive the real service: 202, 409 while in flight, then the report", async () => {
  const h = harness();
  expect(await (await get(h.app)).json()).toEqual({ running: false, report: null });

  const started = await run(h.app);
  expect(started.status).toBe(202);
  expect(await started.json()).toEqual({ running: true });
  expect(await (await get(h.app)).json()).toMatchObject({ running: true, report: null });

  const busy = await run(h.app);
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({ error: "already running", running: true });

  h.release({ categories: [{ label: "Approvals", automation: "Autopilot", steers: [0] }] });
  await h.done;
  const body = (await (await get(h.app)).json()) as { running: boolean; report: StuckReport };
  expect(body.running).toBe(false);
  expect(body.report).toMatchObject({ trigger: "manual", status: "ok" });
  expect(body.report.body!.categories[0]).toMatchObject({ key: "steer:0", label: "Approvals" });
  expect(h.events).toEqual([
    { running: true },
    { running: false, id: body.report.id, status: "ok" },
  ]);
});

test("stuck routes answer 503 when unwired; other methods and paths fall through", async () => {
  const app = makeApp({
    store: new SessionStore(":memory:"),
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
  });
  expect((await get(app)).status).toBe(503);
  expect((await run(app)).status).toBe(503);
  for (const req of [
    new Request("http://x/api/stuck/report", { method: "POST" }),
    new Request("http://x/api/stuck/report/run"),
    new Request("http://x/api/stuck/report/run/x", { method: "POST" }),
  ]) {
    expect((await app.fetch(req)).status).not.toBe(503);
  }
});
