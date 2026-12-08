import { describe, expect, test } from "bun:test";
import {
  parsePeerQuestions,
  projectNativeQuestionDetails,
  projectNativeQuestions,
  selectQuestions,
  type NativeAskDetail,
} from "../src/session-attention";

const HOST = "abcd0000-0000-4000-8000-000000000043";
const A = "abcd0000-0000-4000-8000-000000000001";
const B = "abcd0000-0000-4000-8000-000000000002";

const claudeAsk: NativeAskDetail = {
  toolUseId: "toolu_synthetic",
  nearbyMessage: "PRIVATE_NEARBY",
  questionIds: ["0", "1"],
  questions: [
    {
      question: "Which smoke test should run?",
      header: "Smoke test",
      multiSelect: false,
      allowOther: false,
      options: [
        { label: "Fast", description: "Unit tests only.", preview: "bun test ./test/a.test.ts" },
        {
          label: "Full",
          description: "Every suite.",
          preview: "x".repeat(8000),
          previewTruncated: true,
        },
      ],
    },
    {
      question: "Which targets?",
      header: "",
      multiSelect: true,
      options: [
        { label: "Linux", description: "" },
        { label: "macOS", description: "Apple hosts." },
      ],
    },
  ],
};

describe("native question details", () => {
  test("project every presentation field under the attention reference", () => {
    const details = projectNativeQuestionDetails(HOST, A, "claude", [claudeAsk]);
    const refs = projectNativeQuestions(HOST, A, "claude", [claudeAsk]).map((q) => q.decisionRef);
    expect(details.map((q) => q.decisionRef)).toEqual(refs);
    expect(details[0]).toEqual({
      decisionRef: refs[0]!,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      provider: "claude",
      requestId: "toolu_synthetic",
      questionId: "0",
      requestRefs: refs,
      header: "Smoke test",
      question: "Which smoke test should run?",
      kind: "single",
      multiSelect: false,
      allowOther: false,
      options: [
        { label: "Fast", description: "Unit tests only.", preview: "bun test ./test/a.test.ts" },
        {
          label: "Full",
          description: "Every suite.",
          preview: "x".repeat(8000),
          previewTruncated: true,
        },
      ],
      incomplete: ["preview_truncated"],
    });
    expect(details[1]).toMatchObject({
      questionId: "1",
      kind: "multi",
      multiSelect: true,
      allowOther: true,
      incomplete: ["header_missing", "descriptions_missing"],
    });
    expect(JSON.stringify(details)).not.toContain("PRIVATE_");
  });

  test("identical wording in two sessions keeps distinct references", () => {
    const [a] = projectNativeQuestionDetails(HOST, A, "claude", [claudeAsk]);
    const [b] = projectNativeQuestionDetails(HOST, B, "claude", [claudeAsk]);
    expect(a!.decisionRef).not.toBe(b!.decisionRef);
    expect(a!.revision).not.toBe(b!.revision);
  });

  test("revision changes with the content under the same reference", () => {
    const [before] = projectNativeQuestionDetails(HOST, A, "claude", [claudeAsk]);
    const edited = structuredClone(claudeAsk);
    edited.questions[0]!.options[0]!.description = "Changed.";
    const [after] = projectNativeQuestionDetails(HOST, A, "claude", [edited]);
    expect(after!.decisionRef).toBe(before!.decisionRef);
    expect(after!.revision).not.toBe(before!.revision);
  });

  test("Codex questions report native IDs and keep positions after partial answers", () => {
    const codexAsk: NativeAskDetail = {
      toolUseId: "call_synthetic",
      questionIds: ["target"],
      questions: [
        {
          id: "1",
          question: "Deploy where?",
          header: "Target",
          multiSelect: false,
          kind: "freeform",
          allowOther: true,
          options: [],
        },
      ],
    };
    const [detail] = projectNativeQuestionDetails(HOST, A, "codex", [codexAsk]);
    const [summary] = projectNativeQuestions(HOST, A, "codex", [codexAsk]);
    expect(detail).toMatchObject({
      decisionRef: summary!.decisionRef,
      requestId: "call_synthetic",
      questionId: "target",
      kind: "freeform",
      allowOther: true,
      options: [],
      incomplete: [],
    });
  });

  test("selection returns one requested question or marks it closed", () => {
    const all = projectNativeQuestionDetails(HOST, A, "claude", [claudeAsk]);
    const refs = all.map((q) => q.decisionRef);
    expect(selectQuestions(all, undefined)).toEqual({ openRefs: refs, questions: all });
    expect(selectQuestions(all, refs[1])).toEqual({
      openRefs: refs,
      requested: { decisionRef: refs[1]!, state: "open" },
      questions: [all[1]!],
    });
    expect(selectQuestions([], refs[1])).toEqual({
      openRefs: [],
      requested: { decisionRef: refs[1]!, state: "closed" },
      questions: [],
    });
  });
});

describe("peer question rows", () => {
  const all = projectNativeQuestionDetails(HOST, A, "claude", [claudeAsk]);
  const ref = all[0]!.decisionRef;
  const identity = {
    id: A,
    title: "Synthetic",
    repoPath: "/peer/repo",
    machine: "Builder",
    machineInstanceId: HOST,
    observedAt: 1796313600000,
  };
  const row = (selection: object): Record<string, unknown> => ({
    ...identity,
    availability: "current",
    ...selection,
  });

  test("keeps only contract fields", () => {
    const peer = row({
      ...selectQuestions(all, ref),
      transcript: "PRIVATE",
      questions: [{ ...all[0]!, nearbyMessage: "PRIVATE" }],
    });
    const parsed = parsePeerQuestions(peer, A, HOST, ref);
    expect(parsed as unknown).toEqual(row(selectQuestions(all, ref)));
    expect(JSON.stringify(parsed)).not.toContain("PRIVATE");
  });

  test("rejects inconsistent or foreign answers", () => {
    const selected = selectQuestions(all, ref);
    expect(parsePeerQuestions(row(selected), A, "other-host", ref)).toBeNull();
    expect(parsePeerQuestions(row(selected), A, HOST, undefined)).toBeNull();
    expect(parsePeerQuestions(row(selected), A, HOST, all[1]!.decisionRef)).toBeNull();
    expect(
      parsePeerQuestions(
        row({ ...selected, requested: { decisionRef: ref, state: "closed" } }),
        A,
        HOST,
        ref,
      ),
    ).toBeNull();
    expect(parsePeerQuestions(row({ ...selected, openRefs: [] }), A, HOST, ref)).toBeNull();
    expect(
      parsePeerQuestions(
        row({ ...selected, questions: [{ ...all[0]!, incomplete: ["unknown"] }] }),
        A,
        HOST,
        ref,
      ),
    ).toBeNull();
    expect(parsePeerQuestions({ id: A, availability: "unavailable" }, A, HOST, ref)).toEqual({
      id: A,
      availability: "unavailable",
    });
    expect(
      parsePeerQuestions({ ...row(selected), availability: "archived" }, A, HOST, ref),
    ).toBeNull();
  });
});
