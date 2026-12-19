import { test, expect } from "bun:test";
import { makeAgentIngressApp, makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { ASSISTANT_INGRESS_HEADER } from "../src/assistant-ingress";
import { BrowserTokenSigner } from "../src/browser-token";
import { LASTING_MAX_CHARS, LASTING_MAX_ITEMS } from "../src/lasting-constraints";

const base = {
  name: "lasting",
  prompt: "do the thing",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/lasting",
  worktreePath: "/r-wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_1",
};
const SIGNER = new BrowserTokenSigner(Buffer.alloc(32, 23));

function harness(delivered = true) {
  const store = new SessionStore(":memory:");
  const session = store.create(base);
  const calls: string[] = [];
  const deps: AppDeps = {
    store,
    service: {
      operatorReply: async (_id: string, text: string) => (calls.push(text), delivered),
      releasePlanOnOperatorReply: () => true,
    } as unknown as AppDeps["service"],
    events: new EventHub(),
    assistantIngress: SIGNER,
    usageLimits: { limits: () => ({}) } as unknown as AppDeps["usageLimits"],
  } as AppDeps;
  return { app: makeApp(deps), deps, store, session, calls };
}

const reply = (id: string, body: unknown) =>
  new Request(`http://x/api/sessions/${id}/reply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("a lasting steer is delivered, then stored (trimmed)", async () => {
  const { app, store, session, calls } = harness();
  const res = await app.fetch(
    reply(session.id, { text: "  never touch src/a.ts  ", lasting: true }),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { lasting?: boolean }).lasting).toBe(true);
  expect(calls).toEqual(["  never touch src/a.ts  "]);
  expect(store.listLastingConstraints(session.id).map((c) => c.text)).toEqual([
    "never touch src/a.ts",
  ]);
});

test("a plain steer stores nothing and its response carries no lasting field", async () => {
  const { app, store, session } = harness();
  const res = await app.fetch(reply(session.id, { text: "hello" }));
  expect(res.status).toBe(200);
  expect("lasting" in ((await res.json()) as object)).toBe(false);
  expect(store.listLastingConstraints(session.id)).toEqual([]);
});

test("an undelivered lasting steer is not stored", async () => {
  const { app, store, session } = harness(false);
  expect((await app.fetch(reply(session.id, { text: "x", lasting: true }))).status).toBe(404);
  expect(store.listLastingConstraints(session.id)).toEqual([]);
});

test("too long → 400 before delivery", async () => {
  const { app, store, session, calls } = harness();
  const res = await app.fetch(
    reply(session.id, { text: "x".repeat(LASTING_MAX_CHARS + 1), lasting: true }),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { code: string }).code).toBe("lasting_too_long");
  expect(calls).toEqual([]);
  expect(store.listLastingConstraints(session.id)).toEqual([]);
});

test("full → 409 before delivery", async () => {
  const { app, store, session, calls } = harness();
  for (let i = 0; i < LASTING_MAX_ITEMS; i++) store.addLastingConstraint(session.id, `c${i}`);
  const res = await app.fetch(reply(session.id, { text: "one more", lasting: true }));
  expect(res.status).toBe(409);
  expect(((await res.json()) as { code: string }).code).toBe("lasting_full");
  expect(calls).toEqual([]);
});

test("a skip-auth (agent) caller cannot mark a steer lasting", async () => {
  const { deps, store, session, calls } = harness();
  const app = makeApp(deps, { skipAuth: true });
  const res = await app.fetch(reply(session.id, { text: "x", lasting: true }));
  expect(res.status).toBe(403);
  expect(calls).toEqual([]);
  expect(store.listLastingConstraints(session.id)).toEqual([]);
});

test("GET lists, DELETE removes, unknown ids 404", async () => {
  const { app, store, session } = harness();
  const c = store.addLastingConstraint(session.id, "keep German copy")!;
  const list = await app.fetch(
    new Request(`http://x/api/sessions/${session.id}/lasting-constraints`),
  );
  expect(list.status).toBe(200);
  expect(((await list.json()) as { constraints: unknown[] }).constraints).toEqual([c]);
  const del = (cid: string) =>
    app.fetch(
      new Request(`http://x/api/sessions/${session.id}/lasting-constraints/${cid}`, {
        method: "DELETE",
      }),
    );
  expect((await del(c.id)).status).toBe(200);
  expect((await del(c.id)).status).toBe(404);
  expect(store.listLastingConstraints(session.id)).toEqual([]);
  expect(
    (await app.fetch(new Request(`http://x/api/sessions/nope/lasting-constraints`))).status,
  ).toBe(404);
});

test("lasting-context over the agent ingress: null when none, rendered block when set", async () => {
  const { deps, store, session } = harness();
  const ingress = makeAgentIngressApp(deps);
  const read = () =>
    ingress.fetch(
      new Request(`http://localhost/api/sessions/${session.id}/lasting-context`, {
        headers: { [ASSISTANT_INGRESS_HEADER]: SIGNER.sign(session.id) },
      }),
    );
  const empty = await read();
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ additionalContext: null });
  store.addLastingConstraint(session.id, "never touch src/a.ts");
  const body = (await (await read()).json()) as { additionalContext: string };
  expect(body.additionalContext).toContain("1. never touch src/a.ts");
});

test("the agent ingress refuses the operator's list and remove routes", async () => {
  const { deps, session } = harness();
  const ingress = makeAgentIngressApp(deps);
  const headers = { [ASSISTANT_INGRESS_HEADER]: SIGNER.sign(session.id) };
  const url = `http://localhost/api/sessions/${session.id}/lasting-constraints`;
  expect((await ingress.fetch(new Request(url, { headers }))).status).toBe(404);
  expect((await ingress.fetch(new Request(`${url}/x`, { method: "DELETE", headers }))).status).toBe(
    404,
  );
});
