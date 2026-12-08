import { describe, expect, test } from "bun:test";
import type { AnswerAskOutcome } from "../src/ask-answer-service";
import type { AskQuestion, PendingAsk } from "../src/ask-user-question";
import type { RawAnswer } from "../src/plan-gate";
import {
  parseQuestionAnswerRequest,
  questionAnswerReceipt,
  runQuestionAnswer,
  type QuestionAnswerDeps,
} from "../src/question-answer";
import { projectNativeQuestions } from "../src/session-attention";
import { SessionStore } from "../src/store";

const INSTANCE = "inst-1";
const SESSION = { id: "s1", repoPath: "/r" };

const single = (over: Partial<AskQuestion> = {}): AskQuestion => ({
  question: "Which smoke test?",
  header: "Smoke",
  options: [
    { label: "Unit", description: "" },
    { label: "E2E", description: "" },
  ],
  multiSelect: false,
  ...over,
});

interface Rig {
  deps: QuestionAnswerDeps;
  store: SessionStore;
  calls: { id: string; toolUseId: string; raw: RawAnswer[]; requestId: string }[];
  setAsks: (asks: PendingAsk[] | null, provider?: "claude" | "codex") => void;
}

function rig(
  opts: {
    store?: SessionStore;
    asks?: PendingAsk[];
    provider?: "claude" | "codex";
    outcome?: AnswerAskOutcome | (() => Promise<AnswerAskOutcome>);
    keys?: { sent: number; total: number };
    noAnswer?: boolean;
  } = {},
): Rig {
  const store = opts.store ?? new SessionStore(":memory:");
  let native: { provider: "claude" | "codex"; asks: PendingAsk[] } | null = {
    provider: opts.provider ?? "claude",
    asks: opts.asks ?? [{ toolUseId: "toolu_1", questions: [single()] }],
  };
  const calls: Rig["calls"] = [];
  const deps: QuestionAnswerDeps = {
    store,
    instanceId: INSTANCE,
    currentNativeAsks: () => native,
    answer: opts.noAnswer
      ? undefined
      : async (id, toolUseId, raw, requestId, onKeys) => {
          calls.push({ id, toolUseId, raw, requestId });
          if (opts.keys) onKeys(opts.keys);
          const o = opts.outcome ?? { ok: true, result: "verified" };
          return typeof o === "function" ? o() : o;
        },
  };
  return {
    deps,
    store,
    calls,
    setAsks: (asks, provider = "claude") => (native = asks ? { provider, asks } : null),
  };
}

/** The template an assistant would have read from the attention snapshot. */
function template(r: Rig, index = 0) {
  const native = r.deps.currentNativeAsks(SESSION.id)!;
  const q = projectNativeQuestions(INSTANCE, SESSION.id, native.provider, native.asks)[index]!;
  return { decisionRef: q.decisionRef, revision: q.revision! };
}

let n = 0;
const key = () => `k-${++n}`;

describe("parseQuestionAnswerRequest", () => {
  const ok = { key: "k1", decisionRef: "a".repeat(64), revision: "b".repeat(64), optionIndex: 1 };
  test("accepts the exact shape", () => expect(parseQuestionAnswerRequest(ok)).toEqual(ok));
  test("refuses extra fields, bad keys, refs and indices", () => {
    for (const bad of [
      null,
      [],
      { ...ok, text: "free" },
      { ...ok, key: "" },
      { ...ok, key: "has space" },
      { ...ok, decisionRef: "x" },
      { ...ok, revision: "B".repeat(64) },
      { ...ok, optionIndex: -1 },
      { ...ok, optionIndex: 1.5 },
      { ...ok, optionIndex: 8 },
      { ...ok, optionIndex: "1" },
    ])
      expect(parseQuestionAnswerRequest(bad)).toBeNull();
  });
});

describe("runQuestionAnswer (#4352)", () => {
  test("confirmed normal case: types once, verified receipt without any text", async () => {
    const r = rig({ keys: { sent: 2, total: 2 } });
    const k = key();
    const out = await runQuestionAnswer(r.deps, SESSION, {
      key: k,
      ...template(r),
      optionIndex: 1,
    });
    expect(out).toMatchObject({
      status: 200,
      replayed: false,
      receipt: { key: k, sessionId: "s1", state: "verified", keys: { sent: 2, total: 2 } },
    });
    expect(r.calls).toEqual([
      {
        id: "s1",
        toolUseId: "toolu_1",
        raw: [{ blockId: "", questionId: "0", optionIndices: [1] }],
        requestId: k,
      },
    ]);
    const json = JSON.stringify(out);
    for (const text of ["Which smoke test?", "Unit", "E2E"]) expect(json).not.toContain(text);
    expect(questionAnswerReceipt(r.store, "s1", k)).toMatchObject({ state: "verified" });
  });

  test("same key + payload replays sequentially and concurrently; answer() runs once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const r = rig({
      outcome: async () => {
        await gate;
        return { ok: true, result: "unverified" };
      },
    });
    const req = { key: key(), ...template(r), optionIndex: 0 };
    const first = runQuestionAnswer(r.deps, SESSION, req);
    const dup = runQuestionAnswer(r.deps, SESSION, req);
    expect(questionAnswerReceipt(r.store, "s1", req.key)).toMatchObject({ state: "in_progress" });
    release();
    const [a, b] = await Promise.all([first, dup]);
    expect(a).toMatchObject({ status: 200, replayed: false, receipt: { state: "unverified" } });
    expect(b).toMatchObject({ status: 200, replayed: true, receipt: { state: "unverified" } });
    // The question is gone now; a later retry still replays, never re-validates.
    r.setAsks(null);
    expect(await runQuestionAnswer(r.deps, SESSION, req)).toMatchObject({
      replayed: true,
      receipt: { state: "unverified" },
    });
    expect(r.calls).toHaveLength(1);
  });

  test("a different payload under a used key is a conflict; nothing is typed", async () => {
    const r = rig();
    const req = { key: key(), ...template(r), optionIndex: 0 };
    await runQuestionAnswer(r.deps, SESSION, req);
    expect(await runQuestionAnswer(r.deps, SESSION, { ...req, optionIndex: 1 })).toEqual({
      status: 409,
      error: expect.any(String),
      code: "answer_key_conflict",
    });
    expect(await runQuestionAnswer(r.deps, { id: "s2", repoPath: "/r" }, req)).toMatchObject({
      code: "answer_key_conflict",
    });
    expect(r.calls).toHaveLength(1);
  });

  test("a pending key after a restart settles unclear/restart and is never retyped", async () => {
    const store = new SessionStore(":memory:");
    const r = rig({ store });
    const req = { key: key(), ...template(r), optionIndex: 0 };
    store.reserveQuestionAnswer({
      key: req.key,
      sessionId: "s1",
      repoPath: "/r",
      payloadHash: (await import("../src/dispatch")).payloadHash({
        sessionId: "s1",
        decisionRef: req.decisionRef,
        revision: req.revision,
        optionIndex: 0,
      }),
      decisionRef: req.decisionRef,
      revision: req.revision,
    });
    expect(questionAnswerReceipt(store, "s1", req.key)).toMatchObject({
      state: "unclear",
      code: "restart",
    });
    expect(await runQuestionAnswer(r.deps, SESSION, req)).toMatchObject({
      replayed: true,
      receipt: { state: "unclear", code: "restart" },
    });
    expect(r.calls).toHaveLength(0);
  });

  test("locally answered or replaced question → stale/not_open, nothing typed", async () => {
    const r = rig();
    const t = template(r);
    r.setAsks(null);
    expect(
      await runQuestionAnswer(r.deps, SESSION, { key: key(), ...t, optionIndex: 0 }),
    ).toMatchObject({ receipt: { state: "stale", code: "not_open" } });
    r.setAsks([{ toolUseId: "toolu_2", questions: [single()] }]);
    expect(
      await runQuestionAnswer(r.deps, SESSION, { key: key(), ...t, optionIndex: 0 }),
    ).toMatchObject({ receipt: { state: "stale", code: "not_open" } });
    expect(r.calls).toHaveLength(0);
  });

  test("a ref from another backend or session never matches", async () => {
    const r = rig();
    const t = template(r);
    const other = { ...r.deps, instanceId: "inst-2" };
    expect(
      await runQuestionAnswer(other, SESSION, { key: key(), ...t, optionIndex: 0 }),
    ).toMatchObject({ receipt: { state: "stale", code: "not_open" } });
    expect(
      await runQuestionAnswer(
        r.deps,
        { id: "s9", repoPath: "/r" },
        {
          key: key(),
          ...t,
          optionIndex: 0,
        },
      ),
    ).toMatchObject({ receipt: { state: "stale", code: "not_open" } });
    expect(r.calls).toHaveLength(0);
  });

  test("reordered options change the revision → stale/revision_changed", async () => {
    const r = rig();
    const t = template(r);
    r.setAsks([
      { toolUseId: "toolu_1", questions: [single({ options: [...single().options].reverse() })] },
    ]);
    expect(
      await runQuestionAnswer(r.deps, SESSION, { key: key(), ...t, optionIndex: 0 }),
    ).toMatchObject({ receipt: { state: "stale", code: "revision_changed" } });
    expect(r.calls).toHaveLength(0);
  });

  test("multi-question packets, multi-select and freeform → stale/unsupported_shape", async () => {
    const cases: [PendingAsk[], "claude" | "codex"][] = [
      [[{ toolUseId: "t", questions: [single(), single({ question: "Second?" })] }], "claude"],
      [[{ toolUseId: "t", questions: [single({ multiSelect: true })] }], "claude"],
      [
        [{ toolUseId: "t", questions: [single({ id: "0", kind: "freeform", options: [] })] }],
        "codex",
      ],
    ];
    for (const [asks, provider] of cases) {
      const r = rig({ asks, provider });
      expect(
        await runQuestionAnswer(r.deps, SESSION, { key: key(), ...template(r), optionIndex: 0 }),
      ).toMatchObject({ receipt: { state: "stale", code: "unsupported_shape" } });
      expect(r.calls).toHaveLength(0);
    }
  });

  test("Codex: answers by the question's native id", async () => {
    const r = rig({
      provider: "codex",
      asks: [{ toolUseId: "req-9", questions: [single({ id: "3", kind: "single" })] }],
    });
    await runQuestionAnswer(r.deps, SESSION, { key: key(), ...template(r), optionIndex: 1 });
    expect(r.calls[0]).toMatchObject({
      toolUseId: "req-9",
      raw: [{ questionId: "3", optionIndices: [1] }],
    });
  });

  test("an index the presented question never offered is 400 and reserves nothing", async () => {
    const r = rig();
    const req = { key: key(), ...template(r), optionIndex: 2 };
    expect(await runQuestionAnswer(r.deps, SESSION, req)).toMatchObject({
      status: 400,
      code: "invalid",
    });
    expect(r.store.getQuestionAnswer(req.key)).toBeNull();
  });

  test("outcome mapping", async () => {
    const cases: [AnswerAskOutcome, object][] = [
      [{ ok: true, result: "mismatch" }, { state: "mismatch" }],
      [{ ok: true, result: "unverified" }, { state: "unverified" }],
      [
        { ok: false, status: 409, error: "ask_not_open" },
        { state: "stale", code: "not_open" },
      ],
      [
        { ok: false, status: 409, error: "ask_in_flight" },
        { state: "stale", code: "ask_in_flight" },
      ],
      [
        { ok: false, status: 409, error: "ask_interrupted" },
        { state: "unclear", code: "interrupted", keys: { sent: 1, total: 3 } },
      ],
    ];
    for (const [outcome, receipt] of cases) {
      const r = rig({ outcome, keys: { sent: 1, total: 3 } });
      expect(
        await runQuestionAnswer(r.deps, SESSION, { key: key(), ...template(r), optionIndex: 0 }),
      ).toMatchObject({ receipt });
    }
    const thrown = rig({ outcome: () => Promise.reject(new Error("boom")) });
    expect(
      await runQuestionAnswer(thrown.deps, SESSION, {
        key: key(),
        ...template(thrown),
        optionIndex: 0,
      }),
    ).toMatchObject({ receipt: { state: "unclear", code: "error" } });
  });

  test("no answer service → stale/not_open", async () => {
    const r = rig({ noAnswer: true });
    expect(
      await runQuestionAnswer(r.deps, SESSION, { key: key(), ...template(r), optionIndex: 0 }),
    ).toMatchObject({ receipt: { state: "stale", code: "not_open" } });
  });

  test("two sessions proceed independently while one is still typing", async () => {
    const store = new SessionStore(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const slow = rig({
      store,
      outcome: async () => {
        await gate;
        return { ok: true, result: "verified" };
      },
    });
    const fast = rig({ store });
    const s2 = { id: "s2", repoPath: "/r" };
    const pending = runQuestionAnswer(slow.deps, SESSION, {
      key: key(),
      ...template(slow),
      optionIndex: 0,
    });
    const ref2 = projectNativeQuestions(INSTANCE, "s2", "claude", [
      { toolUseId: "toolu_1", questions: [single()] },
    ])[0]!;
    expect(
      await runQuestionAnswer(fast.deps, s2, {
        key: key(),
        decisionRef: ref2.decisionRef,
        revision: ref2.revision!,
        optionIndex: 0,
      }),
    ).toMatchObject({ receipt: { state: "verified", sessionId: "s2" } });
    release();
    expect(await pending).toMatchObject({ receipt: { state: "verified", sessionId: "s1" } });
  });

  test("a receipt is invisible under another session or an invalid key", async () => {
    const r = rig();
    const req = { key: key(), ...template(r), optionIndex: 0 };
    await runQuestionAnswer(r.deps, SESSION, req);
    expect(questionAnswerReceipt(r.store, "s2", req.key)).toBeNull();
    expect(questionAnswerReceipt(r.store, "s1", "bad key")).toBeNull();
    expect(questionAnswerReceipt(r.store, "s1", "unknown")).toBeNull();
  });
});
