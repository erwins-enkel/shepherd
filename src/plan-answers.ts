import type { VisualBlock, QuestionKind } from "./visual-blocks";
import { fenceUntrusted } from "./untrusted";
import { sanitizeSteerText } from "./steer-text";

/** Agent-facing steer that carries the reviewer's plan findings into the planning PTY. NOT i18n'd. */
export function planSteerText(findings: string[]): string {
  return (
    "The plan reviewer raised these points on `.shepherd-plan.md`. Revise the plan to address each, then stop so it can be re-reviewed:\n\n" +
    findings
      .map((f, i) => fenceUntrusted("finding", sanitizeSteerText(`${i + 1}. ${f}`)))
      .join("\n") +
    // #1948: without this the only legal move is to ADD text, so each round grows the plan, which
    // grows the surface the next round attacks. Observed: a plan reaching 32 KB with 28 success
    // criteria, three "why not X" essay sections and a ledger of addressed findings — written for
    // the reviewer rather than for the implementer.
    // NB: no reference to the reviewer's non-blocking `Suggestions` section here. Only
    // `gate.findings` is steered (steerFindings) — the verdict body stays in the gate for the
    // operator's UI and never reaches the planner's worktree, so naming a section the agent cannot
    // see would just be noise. The list above IS the complete set of what it must address.
    "\n\nRevise IN PLACE and keep the plan tight: edit the sections that are wrong and delete what no " +
    'longer holds. Do NOT append justification or rebuttal sections, a "why not X" essay, or a ledger ' +
    "of which finding each change answers — the plan is an instruction to the implementer, not a reply " +
    "to the reviewer." +
    "\n\nDon't start implementing yet — wait for the plan to be approved."
  );
}

// ── Operator answer round-trip (#803) ──────────────────────────────────────────

/** Raw operator answer from the UI — resolved against the gate's persisted questions.
 *  `optionIndices` is for single (one) / multi (zero+); `text` is for freeform. */
export interface RawAnswer {
  blockId: string;
  questionId: string;
  optionIndices?: number[];
  text?: string;
}

/** A validated answer keyed to a real persisted question. `selected` holds resolved option
 *  labels (single: 1, multi: 0+); `text` is present only for freeform. `blockId`/`questionId`
 *  identify the answered question — the answer route derives durable answered-keys from THESE
 *  (the same resolution pass), so a dropped invalid answer never records a key (#1332). */
export interface ResolvedAnswer {
  blockId: string;
  questionId: string;
  prompt: string;
  kind: QuestionKind;
  selected: string[];
  indices?: number[];
  options?: string[];
  text?: string;
}

/** Resolve raw operator answers against a gate's persisted question-form blocks. Pure, fail-closed.
 *  Questions are keyed by (blockId, questionId) — id uniqueness is only per-block — so the same
 *  questionId in two blocks never clobbers. Drops answers with no matching question. Per kind:
 *   - single: exactly one in-range index kept; otherwise dropped.
 *   - multi: in-range indices kept (deduped, order-preserving); an empty set is kept as an
 *     answered "none selected" (distinct from an absent answer).
 *   - freeform: trimmed non-empty text kept; blank dropped. */
export function resolvePlanAnswers(
  blocks: VisualBlock[],
  answers: RawAnswer[],
  withQuestionContext = false,
): ResolvedAnswer[] {
  if (!Array.isArray(answers)) return [];
  const byKey = indexQuestions(blocks);
  const out: ResolvedAnswer[] = [];
  for (const a of answers) {
    if (!a || typeof a.blockId !== "string" || typeof a.questionId !== "string") continue;
    const q = byKey.get(`${a.blockId} ${a.questionId}`);
    if (!q) continue;
    const resolved = resolveOne(q, a, withQuestionContext);
    // Key derives from a resolved answer only — a dropped invalid/blank answer never records.
    if (resolved) out.push({ blockId: a.blockId, questionId: a.questionId, ...resolved });
  }
  return out;
}

type IndexedQuestion = { prompt: string; kind: QuestionKind; options: string[] };

/** Index a gate's question-form questions by (blockId, questionId) — id uniqueness is only
 *  per-block, so this namespacing keeps the same questionId in two blocks from clobbering. */
function indexQuestions(blocks: VisualBlock[]): Map<string, IndexedQuestion> {
  const byKey = new Map<string, IndexedQuestion>();
  for (const b of blocks) {
    if (b.type !== "question-form") continue;
    for (const q of b.questions) {
      byKey.set(`${b.id} ${q.id}`, { prompt: q.prompt, kind: q.kind, options: q.options ?? [] });
    }
  }
  return byKey;
}

/** Resolve a single raw answer against its question, fail-closed. null = drop. Per kind:
 *   single = exactly one in-range index; multi = in-range indices (empty kept as "none selected");
 *   freeform = trimmed non-empty text. */
function resolveOne(
  q: IndexedQuestion,
  a: RawAnswer,
  withContext: boolean,
): Omit<ResolvedAnswer, "blockId" | "questionId"> | null {
  if (q.kind === "freeform") {
    const text = typeof a.text === "string" ? a.text.trim() : "";
    return text ? { prompt: q.prompt, kind: "freeform", selected: [], text } : null;
  }
  if (!Array.isArray(a.optionIndices)) return null;
  const indices = [
    ...new Set(
      a.optionIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < q.options.length),
    ),
  ];
  if (q.kind === "single" ? indices.length !== 1 : a.optionIndices.length > 0 && !indices.length)
    return null;
  return {
    prompt: q.prompt,
    kind: q.kind,
    selected: indices.map((i) => q.options[i]!),
    ...(withContext && { indices, options: q.options }),
  };
}

/** Agent-facing steer that carries the operator's plan answers into the planning PTY. NOT i18n'd. */
export function planAnswerSteerText(resolved: ResolvedAnswer[]): string {
  const lines = resolved.map((r, i) => {
    const quoted = (label: string, value: string) =>
      fenceUntrusted(label, sanitizeSteerText(value));
    const question = quoted("question", r.prompt);
    if (r.kind === "freeform")
      return `Question ${i + 1}:
${question}
The operator submitted this answer:
${quoted("answer", r.text ?? "")}`;
    if (!r.indices && r.selected.length) {
      return [
        question,
        "The operator selected:",
        ...r.selected.map((text) => quoted("option", text)),
      ].join("\n");
    }
    const options = (r.options ?? []).map(
      (text, n) => `Option ${n + 1}:\n${quoted("option", text)}`,
    );
    const indices = r.indices ?? [];
    return [
      `Question ${i + 1}:`,
      question,
      ...options,
      indices.length
        ? `For question ${i + 1}, the operator selected option(s) ${indices.map((n) => n + 1).join(", ")}.`
        : "Operator selection: (none selected)",
    ].join("\n");
  });
  return (
    "The operator answered the open questions on `.shepherd-plan.md`. Incorporate each answer into the plan, then stop so it can be re-reviewed:\n\n" +
    lines.join("\n") +
    "\n\nDon't start implementing yet — wait for the plan to be approved."
  );
}
