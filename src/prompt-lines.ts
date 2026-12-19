/**
 * Line-list prompt building shared by the critic (`src/critic-core.ts`) and the plan reviewer
 * (`src/plan-gate.ts`). A builder collects its prompt as lines and marks the ones that are
 * operator- or agent-authored text outside a fence (the task, amendments, a plan, prior findings)
 * with {@link verbatim}, so that wording reaches the reader exactly as written. Pure and I/O-free.
 */

/** A prompt line that must reach the reader exactly as written. */
export interface VerbatimLine {
  verbatim: string;
}
export type PromptLine = string | VerbatimLine;

export const verbatim = (text: string): VerbatimLine => ({ verbatim: text });

/** Join prompt lines with "\n". */
export function renderPromptLines(lines: readonly PromptLine[]): string {
  return lines.map((l) => (typeof l === "string" ? l : l.verbatim)).join("\n");
}
