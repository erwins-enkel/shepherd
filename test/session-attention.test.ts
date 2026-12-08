import { describe, expect, test } from "bun:test";
import type { AskQuestion, PendingAsk } from "../src/ask-user-question";
import {
  parsePeerAttention,
  projectNativeQuestionDetails,
  projectNativeQuestions,
  questionRevision,
} from "../src/session-attention";

const question = (over: Partial<AskQuestion> = {}): AskQuestion => ({
  question: "Which smoke test?",
  header: "Smoke",
  options: [
    { label: "Unit", description: "fast" },
    { label: "E2E", description: "slow" },
  ],
  multiSelect: false,
  ...over,
});
const ask = (q: AskQuestion, toolUseId = "toolu_1"): PendingAsk => ({ toolUseId, questions: [q] });

describe("question revision (#4352)", () => {
  test("stable across repeated projections", () => {
    const a = projectNativeQuestions("inst", "s1", "claude", [ask(question())]);
    const b = projectNativeQuestions("inst", "s1", "claude", [ask(question())]);
    expect(a[0]!.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(a[0]!.revision).toBe(b[0]!.revision!);
  });

  test("changes when options are reordered, relabelled or reworded", () => {
    const base = questionRevision("ref", question());
    const reordered = question({ options: [...question().options].reverse() });
    expect(questionRevision("ref", reordered)).not.toBe(base);
    const relabelled = question({
      options: [{ label: "Unit tests", description: "fast" }, question().options[1]!],
    });
    expect(questionRevision("ref", relabelled)).not.toBe(base);
    expect(questionRevision("ref", question({ question: "Which one?" }))).not.toBe(base);
    expect(questionRevision("ref", question({ multiSelect: true }))).not.toBe(base);
    expect(questionRevision("other-ref", question())).not.toBe(base);
  });

  test("attention and question detail carry the same revision", () => {
    const [a] = projectNativeQuestions("inst", "s1", "claude", [ask(question())]);
    const [d] = projectNativeQuestionDetails("inst", "s1", "claude", [
      { ...ask(question()), questionIds: ["0"] },
    ]);
    expect(a!.decisionRef).toBe(d!.decisionRef);
    expect(a!.revision).toBe(d!.revision);
  });

  const peerRow = (q: Record<string, unknown>) => ({
    availability: "current",
    title: "t",
    repoPath: "/r",
    machine: "m",
    machineInstanceId: "inst",
    observedAt: 1,
    attention: "none",
    nativeQuestions: [
      {
        decisionRef: "ref",
        provider: "claude",
        question: "q",
        kind: "single",
        options: ["a"],
        ...q,
      },
    ],
  });

  test("peer rows pass the revision through and stay valid without one", () => {
    const withRev = parsePeerAttention(peerRow({ revision: "abc" }), "s1", "inst");
    expect(withRev).toMatchObject({ nativeQuestions: [{ revision: "abc" }] });
    const without = parsePeerAttention(peerRow({}), "s1", "inst");
    expect(without).toMatchObject({ nativeQuestions: [{ decisionRef: "ref" }] });
    expect(JSON.stringify(without)).not.toContain("revision");
    expect(parsePeerAttention(peerRow({ revision: 3 }), "s1", "inst")).toBeNull();
  });
});
