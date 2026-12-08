import { createHash } from "node:crypto";
import type { AskQuestion, PendingAsk } from "./ask-user-question";
import { isRecord } from "./remote-instances/client";

export interface NativeAttentionQuestion {
  decisionRef: string;
  provider: "claude" | "codex";
  question: string;
  kind: "single" | "multi" | "freeform";
  options: string[];
  /** Content hash of the question as presented (#4352): an answer bound to it is refused once the
   *  wording, the options or their order change. Optional only for older peers. */
  revision?: string;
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

/** A confirmed native ask with each question's native ID, aligned to `questions`. */
export interface NativeAskDetail extends PendingAsk {
  questionIds: string[];
}

export interface NativeQuestionDetailOption {
  label: string;
  description: string;
  preview?: string;
  previewTruncated?: true;
}

export type NativeQuestionGap = "header_missing" | "descriptions_missing" | "preview_truncated";

export interface NativeQuestionDetail {
  decisionRef: string;
  revision: string;
  provider: NativeAttentionQuestion["provider"];
  requestId: string;
  questionId: string;
  requestRefs: string[];
  header: string;
  question: string;
  kind: NativeAttentionQuestion["kind"];
  multiSelect: boolean;
  allowOther: boolean;
  options: NativeQuestionDetailOption[];
  incomplete: NativeQuestionGap[];
}

export interface QuestionSelection {
  openRefs: string[];
  requested?: { decisionRef: string; state: "open" | "closed" };
  questions: NativeQuestionDetail[];
}

interface PositionedQuestion {
  item: AskQuestion;
  index: number;
  decisionRef: string;
}

/** The questions of one ask that have a reference, in provider order. Shared by both projections
 *  so an attention reference always resolves in the detail view. */
export function positionedQuestions(
  instanceId: string,
  sessionId: string,
  provider: NativeAttentionQuestion["provider"],
  { toolUseId, questions }: PendingAsk,
): PositionedQuestion[] {
  return questions.flatMap((item, index) => {
    const position = provider === "claude" ? String(index) : item.id;
    if (position === undefined) return [];
    const decisionRef = occurrenceReference(instanceId, sessionId, "native_question", [
      provider,
      toolUseId,
      position,
    ]);
    return [{ item, index, decisionRef }];
  });
}

const questionKind = (item: AskQuestion) => item.kind ?? (item.multiSelect ? "multi" : "single");

/** The presented question's content revision (#4351, #4352). Option order is part of it, so a
 *  reordered list never accepts an index chosen against the old order. Attention and the question
 *  detail both carry it; an answer is bound to it. */
export function questionRevision(decisionRef: string, item: AskQuestion): string {
  return createHash("sha256")
    .update(JSON.stringify([decisionRef, detailContent(item)]))
    .digest("hex");
}

export function projectNativeQuestions(
  instanceId: string,
  sessionId: string,
  provider: NativeAttentionQuestion["provider"],
  asks: readonly PendingAsk[],
): NativeAttentionQuestion[] {
  return asks.flatMap((ask) =>
    positionedQuestions(instanceId, sessionId, provider, ask).map(({ item, decisionRef }) => ({
      decisionRef,
      provider,
      question: item.question,
      kind: questionKind(item),
      options: item.options.map(({ label }) => label),
      revision: questionRevision(decisionRef, item),
    })),
  );
}

function questionGaps(item: AskQuestion): NativeQuestionGap[] {
  const gaps: NativeQuestionGap[] = [];
  if (!item.header.trim()) gaps.push("header_missing");
  if (item.options.some(({ description }) => !description.trim()))
    gaps.push("descriptions_missing");
  if (item.options.some(({ previewTruncated }) => previewTruncated)) gaps.push("preview_truncated");
  return gaps;
}

function detailContent(item: AskQuestion) {
  const kind = questionKind(item);
  return {
    header: item.header,
    question: item.question,
    kind,
    multiSelect: item.multiSelect,
    allowOther: kind === "freeform" || item.allowOther !== false,
    options: item.options.map(({ label, description, preview, previewTruncated }) => ({
      label,
      description,
      ...(preview === undefined ? {} : { preview }),
      ...(previewTruncated ? { previewTruncated } : {}),
    })),
  };
}

/** Full presentation data of confirmed open native questions. Never adjacent chat text. */
export function projectNativeQuestionDetails(
  instanceId: string,
  sessionId: string,
  provider: NativeAttentionQuestion["provider"],
  asks: readonly NativeAskDetail[],
): NativeQuestionDetail[] {
  return asks.flatMap((ask) => {
    const positioned = positionedQuestions(instanceId, sessionId, provider, ask);
    const requestRefs = positioned.map(({ decisionRef }) => decisionRef);
    return positioned.map(({ item, index, decisionRef }) => {
      const content = detailContent(item);
      return {
        decisionRef,
        revision: questionRevision(decisionRef, item),
        provider,
        requestId: ask.toolUseId,
        questionId: ask.questionIds[index] ?? item.id ?? String(index),
        requestRefs,
        ...content,
        incomplete: questionGaps(item),
      };
    });
  });
}

/** All open questions, or exactly the requested one with its open/closed state. */
export function selectQuestions(
  all: NativeQuestionDetail[],
  decisionRef: string | undefined,
): QuestionSelection {
  const openRefs = all.map((question) => question.decisionRef);
  if (decisionRef === undefined) return { openRefs, questions: all };
  const questions = all.filter((question) => question.decisionRef === decisionRef);
  return {
    openRefs,
    requested: { decisionRef, state: questions.length ? "open" : "closed" },
    questions,
  };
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
  const { decisionRef, provider, question, kind, options, revision } = value;
  if (
    typeof decisionRef !== "string" ||
    (revision !== undefined && typeof revision !== "string") ||
    (provider !== "claude" && provider !== "codex") ||
    typeof question !== "string" ||
    (kind !== "single" && kind !== "multi" && kind !== "freeform") ||
    !Array.isArray(options) ||
    !options.every((option) => typeof option === "string")
  )
    return null;
  return {
    decisionRef,
    provider,
    question,
    kind,
    options,
    ...(revision === undefined ? {} : { revision }),
  };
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

function parsePeerIdentity(row: Record<string, unknown>, id: string, instanceId: string) {
  const { title, repoPath, machine, machineInstanceId, observedAt } = row;
  if (
    machineInstanceId !== instanceId ||
    typeof title !== "string" ||
    typeof repoPath !== "string" ||
    typeof machine !== "string" ||
    typeof observedAt !== "number" ||
    !Number.isSafeInteger(observedAt)
  )
    return null;
  return { id, title, repoPath, machine, machineInstanceId, observedAt };
}

/** Project only fields in the snapshot contract. References already identify host occurrences. */
export function parsePeerAttention(row: Record<string, unknown>, id: string, instanceId: string) {
  const { availability, machineInstanceId } = row;
  if (availability === "unavailable") return unavailableAttention(id);
  if (availability !== "current" && availability !== "archived") return null;
  // Older peers did not check the unrestricted grant at the host's local endpoint.
  if (machineInstanceId === undefined) return unavailableAttention(id);
  const identity = parsePeerIdentity(row, id, instanceId);
  if (!identity) return null;
  const result = row.result === undefined ? undefined : parsePeerResult(row.result);
  if (result === null) return null;
  if (availability === "archived") return result ? { ...identity, availability, result } : null;

  const current = parsePeerCurrent(row);
  return current ? { ...identity, availability, ...current, ...(result ? { result } : {}) } : null;
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const GAPS: readonly unknown[] = ["header_missing", "descriptions_missing", "preview_truncated"];

function parsePeerDetailOption(value: unknown): NativeQuestionDetailOption | null {
  if (!isRecord(value)) return null;
  const { label, description, preview, previewTruncated } = value;
  if (
    typeof label !== "string" ||
    typeof description !== "string" ||
    (preview !== undefined && typeof preview !== "string") ||
    (previewTruncated !== undefined && previewTruncated !== true)
  )
    return null;
  return {
    label,
    description,
    ...(preview === undefined ? {} : { preview }),
    ...(previewTruncated ? { previewTruncated } : {}),
  };
}

const isKind = (value: unknown): value is NativeQuestionDetail["kind"] =>
  value === "single" || value === "multi" || value === "freeform";

/** The reference and native identity fields of a peer's question entry. */
function parsePeerDetailIdentity(value: Record<string, unknown>) {
  const { decisionRef, revision, provider, requestId, questionId, requestRefs } = value;
  if (
    typeof decisionRef !== "string" ||
    typeof revision !== "string" ||
    (provider !== "claude" && provider !== "codex") ||
    typeof requestId !== "string" ||
    typeof questionId !== "string" ||
    !isStringList(requestRefs) ||
    !requestRefs.includes(decisionRef)
  )
    return null;
  return { decisionRef, revision, provider, requestId, questionId, requestRefs } as const;
}

/** The presented content fields of a peer's question entry. */
function parsePeerDetailContent(value: Record<string, unknown>) {
  const { header, question, kind, multiSelect, allowOther, options, incomplete } = value;
  if (
    typeof header !== "string" ||
    typeof question !== "string" ||
    !isKind(kind) ||
    typeof multiSelect !== "boolean" ||
    typeof allowOther !== "boolean" ||
    !Array.isArray(options) ||
    !isStringList(incomplete) ||
    !incomplete.every((gap) => GAPS.includes(gap))
  )
    return null;
  const parsed = options.map(parsePeerDetailOption);
  if (!parsed.every((option) => option !== null)) return null;
  return {
    header,
    question,
    kind,
    multiSelect,
    allowOther,
    options: parsed as NativeQuestionDetailOption[],
    incomplete: incomplete as NativeQuestionGap[],
  };
}

function parsePeerDetail(value: unknown): NativeQuestionDetail | null {
  if (!isRecord(value)) return null;
  const identity = parsePeerDetailIdentity(value);
  const content = parsePeerDetailContent(value);
  return identity && content ? { ...identity, ...content } : null;
}

/** The peer's `requested` must echo our reference and agree with the questions it returned. */
function peerRequestedState(
  requested: unknown,
  decisionRef: string,
  questions: NativeQuestionDetail[],
): "open" | "closed" | null {
  if (!isRecord(requested) || requested.decisionRef !== decisionRef) return null;
  if (questions.length === 0) return requested.state === "closed" ? "closed" : null;
  const open = questions.length === 1 && questions[0]!.decisionRef === decisionRef;
  return open && requested.state === "open" ? "open" : null;
}

function parsePeerSelection(
  row: Record<string, unknown>,
  decisionRef: string | undefined,
): QuestionSelection | null {
  const { openRefs, requested, questions } = row;
  if (!isStringList(openRefs) || !Array.isArray(questions)) return null;
  const details = questions.map(parsePeerDetail);
  if (!details.every((detail) => detail !== null)) return null;
  const parsed = details as NativeQuestionDetail[];
  if (!parsed.every((detail) => openRefs.includes(detail.decisionRef))) return null;
  if (decisionRef === undefined)
    return requested === undefined && parsed.length === openRefs.length
      ? { openRefs, questions: parsed }
      : null;
  const state = peerRequestedState(requested, decisionRef, parsed);
  return state ? { openRefs, requested: { decisionRef, state }, questions: parsed } : null;
}

/** Project a peer's question row onto the contract; null when it is not a valid answer. */
export function parsePeerQuestions(
  row: Record<string, unknown>,
  id: string,
  instanceId: string,
  decisionRef: string | undefined,
) {
  if (row.availability === "unavailable") return unavailableAttention(id);
  if (row.availability !== "current") return null;
  const identity = parsePeerIdentity(row, id, instanceId);
  const selection = parsePeerSelection(row, decisionRef);
  return identity && selection ? { ...identity, availability: "current", ...selection } : null;
}
