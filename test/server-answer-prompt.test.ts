import { test, expect } from "bun:test";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import type { PromptAnswerOutcome } from "../src/prompt-answer-service";

function harness(outcome: PromptAnswerOutcome) {
  const store = new SessionStore(":memory:");
  const calls: unknown[][] = [];
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    promptAnswers: {
      answer: async (...args) => {
        calls.push(args);
        return outcome;
      },
    },
  };
  const session = store.create({
    name: "t",
    prompt: "p",
    repoPath: "/wt",
    baseBranch: "main",
    branch: "shepherd/t",
    worktreePath: "/wt",
    isolated: false,
    herdrSession: "s",
    herdrAgentId: "a",
    claudeSessionId: "c",
    model: null,
  });
  return { app: makeApp(deps), session, calls };
}

const post = (app: ReturnType<typeof makeApp>, id: string, body: unknown) =>
  app.fetch(
    new Request(`http://x/api/sessions/${id}/answer-prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const BODY = { promptId: "p1", optionIndex: 1 };

test("200 with the result; only the prompt and the option reach the service", async () => {
  const h = harness({ ok: true, result: "answered" });
  const res = await post(h.app, h.session.id, { ...BODY, keys: "rm -rf /\r" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ result: "answered" });
  expect(h.calls).toEqual([[h.session.id, "p1", 1]]);
});

test("refusals keep their status and repeat the error as code", async () => {
  const stale = harness({ ok: false, status: 409, error: "prompt_not_open" });
  const res = await post(stale.app, stale.session.id, BODY);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "prompt_not_open", code: "prompt_not_open" });
  const other = harness({ ok: false, status: 400, error: "option_not_offered" });
  expect((await post(other.app, other.session.id, BODY)).status).toBe(400);
});

test("a malformed body is 400 and an unknown session 404, without an answer", async () => {
  const h = harness({ ok: true, result: "answered" });
  for (const bad of [
    {},
    { promptId: "p1" },
    { ...BODY, optionIndex: "1" },
    { ...BODY, optionIndex: 0.5 },
  ])
    expect((await post(h.app, h.session.id, bad)).status).toBe(400);
  expect((await post(h.app, "nope", BODY)).status).toBe(404);
  expect(h.calls).toEqual([]);
});

test("a body that isn't declared JSON is refused", async () => {
  const h = harness({ ok: true, result: "answered" });
  const res = await h.app.fetch(
    new Request(`http://x/api/sessions/${h.session.id}/answer-prompt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(BODY),
    }),
  );
  expect(res.status).toBe(415);
  expect(h.calls).toEqual([]);
});
