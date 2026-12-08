/**
 * Keyed, template-bound answer to exactly ONE native question (#4352).
 *
 * An external assistant shows the user a question from the attention snapshot (`decisionRef` +
 * `revision`), and after the user's explicit choice sends that option under a key it chose BEFORE
 * sending. The key is reserved in SQLite (`question_answers`) before any key press, so a retry
 * after a lost answer, a concurrent duplicate or a retry across a restart replays the first
 * receipt instead of typing twice. `GET /api/sessions/:id/question-answers/:key` reads it.
 *
 * Rules a caller can rely on:
 * - Same key + same payload → the same receipt; a different payload under a used key → 409.
 * - A receipt is FINAL for its key. Nothing is ever retyped; a new attempt needs a new key.
 * - The answer is checked against the CURRENT open question: its reference (backend, session,
 *   native request, position), its content revision (wording, options and their order) and its
 *   shape (one single-select question alone in its request). Anything else is `stale` with
 *   nothing typed. Missing answers of a multi-question request are never filled in.
 * - Typing and verification are `AskAnswerService`'s (Claude PostToolUse, Codex reply records).
 *   HTTP success or an async acceptance is never `verified`.
 * - A `pending` row no request in this process is running was cut off by a restart: keys may have
 *   landed, so it settles `unclear`, never retried.
 * - No question or answer text is stored, returned or logged here.
 */
import type { AnswerAskOutcome } from "./ask-answer-service";
import type { PendingAsk } from "./ask-user-question";
import { isValidDispatchId, payloadHash } from "./dispatch";
import type { RawAnswer } from "./plan-gate";
import { positionedQuestions, questionRevision } from "./session-attention";
import type { SessionStore } from "./store";
import type { QuestionAnswerOutcome, QuestionAnswerRecord, QuestionAnswerState } from "./types";

type AnswerStore = Pick<
  SessionStore,
  "reserveQuestionAnswer" | "getQuestionAnswer" | "settleQuestionAnswer"
>;

export interface QuestionAnswerDeps {
  store: AnswerStore;
  /** This server's instance id — the backend part of every local `decisionRef`. */
  instanceId: string;
  /** poller.currentNativeAsks: the confirmed open native questions of a session. */
  currentNativeAsks: (
    id: string,
  ) => { provider: "claude" | "codex"; asks: readonly PendingAsk[] } | null;
  /** AskAnswerService.answer; absent ⇒ nothing can be answered here. */
  answer?: (
    id: string,
    toolUseId: string,
    raw: RawAnswer[],
    requestId: string,
    onKeys: (keys: { sent: number; total: number }) => void,
  ) => Promise<AnswerAskOutcome>;
}

export interface QuestionAnswerRequest {
  key: string;
  decisionRef: string;
  revision: string;
  optionIndex: number;
}

/** What the API reports: the record minus its internals, `pending` as `in_progress`. */
export interface QuestionAnswerReceipt {
  key: string;
  sessionId: string;
  decisionRef: string;
  revision: string;
  state: Exclude<QuestionAnswerState, "pending"> | "in_progress";
  code?: string;
  keys?: { sent: number; total: number };
  createdAt: number;
  updatedAt: number;
}

export type QuestionAnswerResult =
  | { status: 200; receipt: QuestionAnswerReceipt; replayed: boolean }
  | { status: 400 | 409; error: string; code: string };

/** Option indices a native single-select can carry (Claude ≤ 4, Codex ≤ 8 options). */
const MAX_OPTION_INDEX = 7;

/** Structural check of an untrusted body; null when it is not a well-formed request. */
export function parseQuestionAnswerRequest(body: unknown): QuestionAnswerRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !["key", "decisionRef", "revision", "optionIndex"].includes(k)))
    return null;
  const { key, decisionRef, revision, optionIndex } = b;
  if (typeof key !== "string" || !isValidDispatchId(key)) return null;
  if (typeof decisionRef !== "string" || !/^[0-9a-f]{64}$/.test(decisionRef)) return null;
  if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision)) return null;
  if (
    typeof optionIndex !== "number" ||
    !Number.isInteger(optionIndex) ||
    optionIndex < 0 ||
    optionIndex > MAX_OPTION_INDEX
  )
    return null;
  return { key, decisionRef, revision, optionIndex };
}

// ── in-flight registry (process-wide, like src/dispatch.ts) ───────────────────

const inflight = new Map<string, Promise<void>>();

const settled = (
  state: QuestionAnswerOutcome["state"],
  code: string | null = null,
  keys: { sent: number; total: number } | null = null,
): QuestionAnswerOutcome => ({
  state,
  code,
  keysSent: keys?.sent ?? null,
  keysTotal: keys?.total ?? null,
});

/** The record, after settling a `pending` row no request in THIS process is running. */
function current(store: AnswerStore, key: string): QuestionAnswerRecord | null {
  const r = store.getQuestionAnswer(key);
  if (r?.state !== "pending" || inflight.has(key)) return r;
  store.settleQuestionAnswer(key, settled("unclear", "restart"));
  return store.getQuestionAnswer(key);
}

function toReceipt(r: QuestionAnswerRecord): QuestionAnswerReceipt {
  return {
    key: r.key,
    sessionId: r.sessionId,
    decisionRef: r.decisionRef,
    revision: r.revision,
    state: r.state === "pending" ? "in_progress" : r.state,
    ...(r.code ? { code: r.code } : {}),
    ...(r.keysSent !== null && r.keysTotal !== null
      ? { keys: { sent: r.keysSent, total: r.keysTotal } }
      : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** `GET …/question-answers/:key` — null when the key is unknown or belongs to another session. */
export function questionAnswerReceipt(
  store: AnswerStore,
  sessionId: string,
  key: string,
): QuestionAnswerReceipt | null {
  if (!isValidDispatchId(key)) return null;
  const r = store.getQuestionAnswer(key);
  if (!r || r.sessionId !== sessionId) return null;
  return toReceipt(current(store, key)!);
}

interface Target {
  toolUseId: string;
  questionId: string;
  revision: string;
  options: number;
  /** One single-select question alone in its request. */
  answerable: boolean;
}

/** The open question `decisionRef` names right now, or null when none does. */
function findTarget(deps: QuestionAnswerDeps, sessionId: string, ref: string): Target | null {
  const native = deps.currentNativeAsks(sessionId);
  if (!native) return null;
  for (const ask of native.asks) {
    const positioned = positionedQuestions(deps.instanceId, sessionId, native.provider, ask);
    const hit = positioned.find(({ decisionRef }) => decisionRef === ref);
    if (!hit) continue;
    const { item, index } = hit;
    const kind = item.kind ?? (item.multiSelect ? "multi" : "single");
    return {
      toolUseId: ask.toolUseId,
      questionId: item.id ?? String(index),
      revision: questionRevision(ref, item),
      options: item.options.length,
      answerable:
        ask.questions.length === 1 &&
        kind === "single" &&
        !item.multiSelect &&
        item.options.length > 0,
    };
  }
  return null;
}

/** The receipt state an `answer-ask` outcome maps to. */
function outcomeOf(
  out: AnswerAskOutcome,
  keys: { sent: number; total: number } | null,
): QuestionAnswerOutcome {
  if (out.ok) return settled(out.result, null, keys);
  if (out.error === "ask_interrupted") return settled("unclear", "interrupted", keys);
  if (out.error === "ask_in_flight") return settled("stale", "ask_in_flight", keys);
  if (out.status === 400) return settled("stale", "unsupported_shape", keys);
  return settled("stale", "not_open", keys);
}

function replay(store: AnswerStore, key: string): QuestionAnswerResult {
  return { status: 200, receipt: toReceipt(current(store, key)!), replayed: true };
}

async function answerRetry(
  store: AnswerStore,
  key: string,
  hash: string,
): Promise<QuestionAnswerResult> {
  if (store.getQuestionAnswer(key)?.payloadHash !== hash)
    return {
      status: 409,
      error: "this key was already used with a different answer",
      code: "answer_key_conflict",
    };
  await inflight.get(key);
  return replay(store, key);
}

/**
 * `POST …/question-answers` — answer at most once per key. `repoPath` is the session's, recorded
 * so the receipt follows the same repository boundary.
 */
export async function runQuestionAnswer(
  deps: QuestionAnswerDeps,
  session: { id: string; repoPath: string },
  req: QuestionAnswerRequest,
): Promise<QuestionAnswerResult> {
  const { store } = deps;
  const hash = payloadHash({
    sessionId: session.id,
    decisionRef: req.decisionRef,
    revision: req.revision,
    optionIndex: req.optionIndex,
  });
  if (store.getQuestionAnswer(req.key)) return answerRetry(store, req.key, hash);

  const target = findTarget(deps, session.id, req.decisionRef);
  // An index the presented question never offered is a client error, not a stale question.
  if (target?.answerable && target.revision === req.revision && req.optionIndex >= target.options)
    return { status: 400, error: "optionIndex is not an option of this question", code: "invalid" };

  const row = {
    key: req.key,
    sessionId: session.id,
    repoPath: session.repoPath,
    payloadHash: hash,
    decisionRef: req.decisionRef,
    revision: req.revision,
  };
  if (!store.reserveQuestionAnswer(row)) return answerRetry(store, req.key, hash);
  // Same tick as the reservation: a duplicate never sees the row without the in-flight entry.
  let done!: () => void;
  inflight.set(req.key, new Promise<void>((resolve) => (done = resolve)));
  try {
    store.settleQuestionAnswer(req.key, await deliver(deps, session.id, req, target));
  } catch {
    store.settleQuestionAnswer(req.key, settled("unclear", "error"));
  } finally {
    inflight.delete(req.key);
    done();
  }
  return { status: 200, receipt: toReceipt(store.getQuestionAnswer(req.key)!), replayed: false };
}

async function deliver(
  deps: QuestionAnswerDeps,
  sessionId: string,
  req: QuestionAnswerRequest,
  target: Target | null,
): Promise<QuestionAnswerOutcome> {
  if (!target || !deps.answer) return settled("stale", "not_open");
  if (target.revision !== req.revision) return settled("stale", "revision_changed");
  if (!target.answerable) return settled("stale", "unsupported_shape");
  let keys: { sent: number; total: number } | null = null;
  const raw: RawAnswer[] = [
    { blockId: "", questionId: target.questionId, optionIndices: [req.optionIndex] },
  ];
  const out = await deps.answer(sessionId, target.toolUseId, raw, req.key, (k) => (keys = k));
  return outcomeOf(out, keys);
}
