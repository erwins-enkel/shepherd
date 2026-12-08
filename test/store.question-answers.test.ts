import { expect, test } from "bun:test";
import { SessionStore } from "../src/store";

const row = {
  key: "k1",
  sessionId: "s1",
  repoPath: "/r",
  payloadHash: "h1",
  decisionRef: "d1",
  revision: "r1",
};

test("question_answers: reserve claims a key exactly once", () => {
  const s = new SessionStore(":memory:");
  expect(s.reserveQuestionAnswer(row, 1000)).toBe(true);
  expect(s.reserveQuestionAnswer({ ...row, payloadHash: "h2" }, 1001)).toBe(false);
  expect(s.getQuestionAnswer("k1")).toEqual({
    ...row,
    state: "pending",
    code: null,
    keysSent: null,
    keysTotal: null,
    createdAt: 1000,
    updatedAt: 1000,
  });
  expect(s.getQuestionAnswer("nope")).toBeNull();
});

test("question_answers: settle writes an outcome once, only over pending", () => {
  const s = new SessionStore(":memory:");
  s.reserveQuestionAnswer(row, 1000);
  s.settleQuestionAnswer(
    "k1",
    { state: "unclear", code: "interrupted", keysSent: 2, keysTotal: 4 },
    2000,
  );
  s.settleQuestionAnswer("k1", { state: "verified", code: null, keysSent: 4, keysTotal: 4 }, 3000);
  expect(s.getQuestionAnswer("k1")).toMatchObject({
    state: "unclear",
    code: "interrupted",
    keysSent: 2,
    keysTotal: 4,
    updatedAt: 2000,
  });
});
