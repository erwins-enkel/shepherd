import { test, expect } from "bun:test";
import { makeApp, type AppDeps } from "../src/server";
import type { SessionStore } from "../src/store";
import type { SessionService } from "../src/service";
import type { EventHub } from "../src/events";
import { DiagnosticsAcceptError } from "../src/diagnostics";
import type { DiagnosticsSnapshot } from "../src/types";

const SNAPSHOT: DiagnosticsSnapshot = {
  checks: [
    { id: "sandbox_egress", state: "warning", hintKey: "h", accepted: true },
    { id: "bun", state: "ok", hintKey: "diagnostics_hint_bun_ok" },
  ],
  generatedAt: 1,
  overall: "ok",
};

type Call = { op: "accept" | "unaccept"; id: string };

// AppDeps whose diagnostics.accept/unaccept record calls and answer per checkId.
function deps(calls: Call[], emitted: string[], withDiagnostics = true): AppDeps {
  const answer = async (op: Call["op"], id: string) => {
    calls.push({ op, id });
    if (id === "nope") throw new DiagnosticsAcceptError("unknown");
    if (id === "bun") throw new DiagnosticsAcceptError("not-acceptable");
    return SNAPSHOT;
  };
  return {
    store: {} as SessionStore,
    service: {} as SessionService,
    events: { emit: (e: string) => emitted.push(e) } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
    diagnostics: withDiagnostics
      ? ({
          current: async () => SNAPSHOT,
          check: async () => SNAPSHOT,
          fix: async () => SNAPSHOT,
          accept: (id: string) => answer("accept", id),
          unaccept: (id: string) => answer("unaccept", id),
        } as unknown as AppDeps["diagnostics"])
      : undefined,
  };
}

function post(action: string, body: unknown, method = "POST"): Request {
  return new Request(`http://localhost/api/diagnostics/${action}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

test("POST /api/diagnostics/accept|unaccept returns + pushes the snapshot", async () => {
  const calls: Call[] = [];
  const emitted: string[] = [];
  const app = makeApp(deps(calls, emitted));
  for (const op of ["accept", "unaccept"] as const) {
    const res = await app.fetch(post(op, { checkId: "sandbox_egress" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SNAPSHOT);
  }
  expect(calls).toEqual([
    { op: "accept", id: "sandbox_egress" },
    { op: "unaccept", id: "sandbox_egress" },
  ]);
  expect(emitted).toEqual(["diagnostics:status", "diagnostics:status"]);
});

test("POST /api/diagnostics/accept refusals: 400 / 404 / 409 / 405 / 503, never a push", async () => {
  const emitted: string[] = [];
  const app = makeApp(deps([], emitted));
  expect((await app.fetch(post("accept", {}))).status).toBe(400);
  expect((await app.fetch(post("accept", { checkId: 3 }))).status).toBe(400);
  expect((await app.fetch(post("accept", { checkId: "nope" }))).status).toBe(404);
  expect((await app.fetch(post("accept", { checkId: "bun" }))).status).toBe(409);
  expect((await app.fetch(post("accept", null, "GET"))).status).toBe(405);
  expect(emitted).toEqual([]);
  const bare = makeApp(deps([], emitted, false));
  expect((await bare.fetch(post("unaccept", { checkId: "x" }))).status).toBe(503);
});
