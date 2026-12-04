import { createHash } from "node:crypto";
import type { PendingAsk } from "./ask-user-question";
import { isRecord } from "./remote-instances/client";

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

function occurrenceReference(
  instanceId: string,
  sessionId: string,
  kind: string,
  occurrence: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([instanceId, sessionId, kind, ...occurrence]))
    .digest("hex");
}

export function projectResearchResult(instanceId: string, sessionId: string, url: string) {
  return {
    resultRef: occurrenceReference(instanceId, sessionId, "research_result", [url]),
    url,
  };
}

export function projectPlanApproval(
  instanceId: string,
  sessionId: string,
  source: AttentionPlanApproval["source"],
  occurrence: string,
): AttentionPlanApproval {
  return {
    source,
    decisionRef: occurrenceReference(instanceId, sessionId, "plan_approval", [source, occurrence]),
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
          decisionRef: occurrenceReference(instanceId, sessionId, "native_question", [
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

export function unavailableAttention(id: string) {
  return { id, availability: "unavailable" } as const;
}

function parsePeerResult(value: unknown) {
  if (!isRecord(value)) return null;
  const { resultRef, url } = value;
  if (typeof resultRef !== "string" || typeof url !== "string") return null;
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) return null;
  return { resultRef, url };
}

function parsePeerQuestion(value: unknown): NativeAttentionQuestion | null {
  if (!isRecord(value)) return null;
  const { decisionRef, provider, question, kind, options } = value;
  if (
    typeof decisionRef !== "string" ||
    (provider !== "claude" && provider !== "codex") ||
    typeof question !== "string" ||
    (kind !== "single" && kind !== "multi" && kind !== "freeform") ||
    !Array.isArray(options) ||
    !options.every((option) => typeof option === "string")
  )
    return null;
  return { decisionRef, provider, question, kind, options };
}

function parsePeerPlanApproval(value: unknown): AttentionPlanApproval | null {
  if (!isRecord(value)) return null;
  const { decisionRef, source } = value;
  return typeof decisionRef === "string" && (source === "native" || source === "shepherd")
    ? { decisionRef, source }
    : null;
}

function parsePeerList<T>(value: unknown, project: (entry: unknown) => T | null, max = Infinity) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
  const entries = value.map(project);
  return entries.every((entry) => entry !== null) ? entries : null;
}

function parsePeerCurrent(row: Record<string, unknown>) {
  const nativeQuestions = parsePeerList(row.nativeQuestions, parsePeerQuestion);
  const planApprovals = parsePeerList(row.planApprovals, parsePeerPlanApproval, 2);
  const { attention, haltReason } = row;
  if (nativeQuestions === null || planApprovals === null) return null;
  const decisions = {
    ...(nativeQuestions ? { nativeQuestions } : {}),
    ...(planApprovals ? { planApprovals } : {}),
  };
  if (attention === "none" && haltReason === undefined) return { ...decisions, attention };
  if (
    attention === "halted" &&
    (haltReason === "operator" || haltReason === "usage_limit" || haltReason === "error")
  )
    return { ...decisions, attention, haltReason };
  return null;
}

/** Project only fields in the snapshot contract. References already identify host occurrences. */
export function parsePeerAttention(row: Record<string, unknown>, id: string, instanceId: string) {
  const { availability, title, repoPath, machine, machineInstanceId, observedAt } = row;
  if (availability === "unavailable") return unavailableAttention(id);
  if (availability !== "current" && availability !== "archived") return null;
  // Older peers did not check the unrestricted grant at the host's local endpoint.
  if (machineInstanceId === undefined) return unavailableAttention(id);
  if (
    machineInstanceId !== instanceId ||
    typeof title !== "string" ||
    typeof repoPath !== "string" ||
    typeof machine !== "string" ||
    !Number.isSafeInteger(observedAt)
  )
    return null;

  const identity = { id, title, repoPath, machine, machineInstanceId, observedAt };
  const result = row.result === undefined ? undefined : parsePeerResult(row.result);
  if (result === null) return null;
  if (availability === "archived") return result ? { ...identity, availability, result } : null;

  const current = parsePeerCurrent(row);
  return current ? { ...identity, availability, ...current, ...(result ? { result } : {}) } : null;
}
