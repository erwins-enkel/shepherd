import { createHash } from "node:crypto";
import type { PendingAsk } from "./ask-user-question";

export interface NativeAttentionQuestion {
  decisionRef: string;
  provider: "claude" | "codex";
  question: string;
  kind: "single" | "multi" | "freeform";
  options: string[];
}

export interface AttentionPlanApproval {
  source: "native" | "shepherd";
  decisionRef: string;
}

function decisionReference(
  instanceId: string,
  sessionId: string,
  kind: string,
  occurrence: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([instanceId, sessionId, kind, ...occurrence]))
    .digest("hex");
}

export function projectPlanApproval(
  instanceId: string,
  sessionId: string,
  source: AttentionPlanApproval["source"],
  occurrence: string,
): AttentionPlanApproval {
  return {
    source,
    decisionRef: decisionReference(instanceId, sessionId, "plan_approval", [source, occurrence]),
  };
}

export function projectNativeQuestions(
  instanceId: string,
  sessionId: string,
  provider: NativeAttentionQuestion["provider"],
  asks: readonly PendingAsk[],
): NativeAttentionQuestion[] {
  return asks.flatMap(({ toolUseId, questions }) =>
    questions.flatMap((item, index) => {
      const position = provider === "claude" ? String(index) : item.id;
      if (position === undefined) return [];
      return [
        {
          decisionRef: decisionReference(instanceId, sessionId, "native_question", [
            provider,
            toolUseId,
            position,
          ]),
          provider,
          question: item.question,
          kind: item.kind ?? (item.multiSelect ? "multi" : "single"),
          options: item.options.map(({ label }) => label),
        },
      ];
    }),
  );
}
