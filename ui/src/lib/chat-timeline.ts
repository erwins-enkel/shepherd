import type { ChatEntry, PendingSend } from "./assistant-chat";
import type { ActivityEntry, AnsweredQuestion, BlockReason } from "./types";
import { clock } from "./activity";

/** One row of a session's Chat: a conversation row, or a run of tool calls between two of them. */
export type TimelineRow =
  | (ChatEntry & { key: string })
  | (AnsweredQuestion & { kind: "answered-question"; key: string })
  | { kind: "tools"; calls: ActivityEntry[]; ts: number; key: string };

/**
 * The conversation rows and tool calls in transcript order; consecutive calls collapse into one
 * run. On an equal stamp the message goes first (a turn's text precedes its tool calls). A message
 * with no stamp keeps its place among the messages. Keys stay stable as rows are appended, so a
 * new row does not re-render (and re-parse) every row above it.
 */
export function chatTimeline(
  entries: readonly ChatEntry[],
  tools: readonly ActivityEntry[] = [],
  answers: readonly AnsweredQuestion[] = [],
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const seen: Record<string, number> = {};
  const keyOf = (base: string) => {
    const n = seen[base] ?? 0;
    seen[base] = n + 1;
    return `${base}:${n}`;
  };
  let t = 0;
  let a = 0;
  const pushTool = (call: ActivityEntry) => {
    const last = rows.at(-1);
    if (last?.kind === "tools") last.calls.push(call);
    else rows.push({ kind: "tools", calls: [call], ts: call.ts, key: keyOf(`tools:${call.ts}`) });
  };
  const pushBefore = (ts: number) => {
    while (true) {
      const toolAt = tools[t]?.ts ?? Infinity;
      const answerAt = answers[a]?.ts ?? Infinity;
      if (Math.min(toolAt, answerAt) >= ts) return;
      if (toolAt <= answerAt) pushTool(tools[t++]!);
      else {
        const answer = answers[a++]!;
        rows.push({ ...answer, kind: "answered-question", key: `answered:${answer.id}` });
      }
    }
  };
  for (const e of entries) {
    if (e.ts > 0) pushBefore(e.ts);
    rows.push({ ...e, key: keyOf(`${e.kind}:${e.ts}`) });
  }
  pushBefore(Infinity);
  return rows;
}

/** Where the Chat shows the sends the transcript has not logged ({@link PendingSend}): each one
 *  above the first row stamped later than its `after` (what the agent wrote since, its answer
 *  among it), else below every row. `before[i]` goes ahead of row `i`. Only transcript stamps are
 *  compared, so the browser's clock never decides the order. */
export function waitingSlots<T extends Pick<PendingSend, "after">>(
  rows: readonly Pick<TimelineRow, "ts">[],
  waiting: readonly T[],
): { before: T[][]; tail: T[] } {
  const before: T[][] = rows.map(() => []);
  const tail: T[] = [];
  for (const p of waiting) {
    const after = p.after;
    const i = after === undefined ? -1 : rows.findIndex((r) => r.ts > after);
    (i < 0 ? tail : before[i]).push(p);
  }
  return { before, tail };
}

/** A row's place in the Chat's ledger: the gutter time it shows (null: same minute as the time
 *  above, or no stamp) and whether it opens a turn (the operator's message, a Shepherd steer or a
 *  compaction, never the first row). A turn always shows its time, so each one stays anchored. */
export interface LedgerMark {
  time: string | null;
  turn: boolean;
}

const TURN_KINDS: ReadonlySet<TimelineRow["kind"]> = new Set(["user", "steer", "compaction"]);

export function ledger(rows: readonly Pick<TimelineRow, "kind" | "ts">[]): LedgerMark[] {
  let shown: string | null = null;
  return rows.map((row, i) => {
    const turn = i > 0 && TURN_KINDS.has(row.kind);
    const label = row.ts > 0 ? clock(row.ts) : null;
    const time = label && (turn || label !== shown) ? label : null;
    if (time) shown = time;
    return { time, turn };
  });
}

const OPTION_LINE_RE = /^[\s│|]*[❯>*]?\s*\d+[.)]/;
const CONTEXT_LINES = 6;

/** The terminal lines a blocked prompt asks with: what the server recovered above a tail that lost
 *  option 1, else those above its option run (all of the tail when it has none, as with a (y/n)
 *  prompt), the last few. */
export function blockContext({ tail, context }: Pick<BlockReason, "tail" | "context">): string[] {
  if (context) return context;
  const first = tail.findIndex((l) => OPTION_LINE_RE.test(l));
  return (first < 0 ? tail : tail.slice(0, first)).slice(-CONTEXT_LINES);
}

/** How the Chat answers a blocked prompt: buttons for a menu or a (y/n) prompt, a notice for an
 *  exhausted quota. Null for the rest: the composer answers an input prompt, and anything the
 *  Chat can't represent points to the Terminal. */
export type BlockCard = "menu" | "yes-no" | "quota";

export function blockCard(block: BlockReason | null): BlockCard | null {
  if (!block) return null;
  if (block.shape === "menu") return block.options.length > 0 ? "menu" : null;
  if (block.shape === "yes-no" || block.shape === "quota") return block.shape;
  return null;
}
