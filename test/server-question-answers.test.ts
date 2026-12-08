import { expect, test } from "bun:test";
import type { AnswerAskOutcome } from "../src/ask-answer-service";
import type { PendingAsk } from "../src/ask-user-question";
import { EventHub } from "../src/events";
import { instanceIdentity } from "../src/remote-instances/identity";
import { makeApp, type AppDeps } from "../src/server";
import { projectNativeQuestions } from "../src/session-attention";
import { SessionStore } from "../src/store";

const ASK: PendingAsk = {
  toolUseId: "toolu_1",
  questions: [
    {
      question: "Secret wording?",
      header: "H",
      multiSelect: false,
      options: [
        { label: "Alpha label", description: "" },
        { label: "Beta label", description: "" },
      ],
    },
  ],
};

function harness(outcome: AnswerAskOutcome = { ok: true, result: "verified" }) {
  const store = new SessionStore(":memory:");
  const calls: unknown[][] = [];
  let asks: PendingAsk[] | null = [ASK];
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    poller: {
      currentNativeAsks: () => (asks ? { provider: "claude" as const, asks } : null),
    } as any,
    askAnswers: {
      answer: async (...args) => {
        calls.push(args);
        args[4]?.({ sent: 2, total: 2 });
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
  const [q] = projectNativeQuestions(instanceIdentity(store).instanceId, session.id, "claude", [
    ASK,
  ]);
  return {
    app: makeApp(deps),
    session,
    calls,
    ref: { decisionRef: q!.decisionRef, revision: q!.revision! },
    close: () => (asks = null),
  };
}

const post = (app: ReturnType<typeof makeApp>, id: string, body: unknown) =>
  app.fetch(
    new Request(`http://x/api/sessions/${id}/question-answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const get = (app: ReturnType<typeof makeApp>, id: string, key: string) =>
  app.fetch(new Request(`http://x/api/sessions/${id}/question-answers/${key}`));

test("answers the bound question once and serves the same receipt to retries and reads", async () => {
  const h = harness();
  const body = { key: "demo-answer-1", ...h.ref, optionIndex: 1 };
  const first = await post(h.app, h.session.id, body);
  expect(first.status).toBe(200);
  expect(first.headers.get("Idempotent-Replayed")).toBeNull();
  const receipt = await first.json();
  expect(receipt).toMatchObject({
    key: "demo-answer-1",
    sessionId: h.session.id,
    decisionRef: h.ref.decisionRef,
    revision: h.ref.revision,
    state: "verified",
    keys: { sent: 2, total: 2 },
  });
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]!.slice(0, 4)).toEqual([
    h.session.id,
    "toolu_1",
    [{ blockId: "", questionId: "0", optionIndices: [1] }],
    "demo-answer-1",
  ]);

  const again = await post(h.app, h.session.id, body);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(receipt);
  expect(await (await get(h.app, h.session.id, "demo-answer-1")).json()).toEqual(receipt);
  expect(h.calls).toHaveLength(1);
  for (const text of ["Secret wording?", "Alpha label", "Beta label"])
    expect(JSON.stringify(receipt)).not.toContain(text);
});

test("409 on a different answer under a used key", async () => {
  const h = harness();
  await post(h.app, h.session.id, { key: "k1", ...h.ref, optionIndex: 0 });
  const res = await post(h.app, h.session.id, { key: "k1", ...h.ref, optionIndex: 1 });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "answer_key_conflict" });
  expect(h.calls).toHaveLength(1);
});

test("a question answered locally first is a stale receipt, nothing typed", async () => {
  const h = harness();
  h.close();
  const res = await post(h.app, h.session.id, { key: "k2", ...h.ref, optionIndex: 0 });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ state: "stale", code: "not_open" });
  expect(h.calls).toHaveLength(0);
});

test("400 on a malformed body or an option the question never offered; 404s", async () => {
  const h = harness();
  for (const bad of [{}, { key: "k", ...h.ref }, { key: "k", ...h.ref, optionIndex: 0, x: 1 }])
    expect((await post(h.app, h.session.id, bad)).status).toBe(400);
  expect((await post(h.app, h.session.id, { key: "k3", ...h.ref, optionIndex: 5 })).status).toBe(
    400,
  );
  expect((await post(h.app, "nope", { key: "k4", ...h.ref, optionIndex: 0 })).status).toBe(404);
  expect((await get(h.app, h.session.id, "never-sent")).status).toBe(404);
  expect((await get(h.app, "nope", "k")).status).toBe(404);
  expect(h.calls).toHaveLength(0);
});

test("the log line names the key but never question or answer text", async () => {
  const h = harness({ ok: true, result: "mismatch" });
  const lines: string[] = [];
  const { info, warn } = console;
  console.info = console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await post(h.app, h.session.id, { key: "k5", ...h.ref, optionIndex: 0 });
  } finally {
    Object.assign(console, { info, warn });
  }
  const all = lines.join("\n");
  for (const text of ["Secret wording?", "Alpha label", "Beta label"])
    expect(all).not.toContain(text);
});
