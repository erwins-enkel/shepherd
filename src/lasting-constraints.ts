/** Lasting steer constraints (#4590): a steer the operator marked "lasting" is stored per session so
 *  a Claude compaction, which summarizes the pasted steer away, cannot drop it. After a compaction
 *  the `SessionStart(compact)` command hook (scripts/compact-context.mjs) reads
 *  {@link renderLastingContext} back over the agent ingress and hands it to Claude as context.
 *
 *  Pure: rows in, context text out. */

/** One lasting constraint: the steer text exactly as delivered. */
export interface LastingConstraint {
  id: string;
  sessionId: string;
  text: string;
  createdAt: number;
}

/** Most constraints one session keeps. A lasting steer past it is refused, never evicting one. */
export const LASTING_MAX_ITEMS = 10;
/** Longest constraint text. With {@link LASTING_MAX_ITEMS} the rendered block stays well under
 *  Claude Code's 10,000-character `additionalContext` cap. */
export const LASTING_MAX_CHARS = 800;

/** The context a compacted session gets back, or null when it has no lasting constraints (then the
 *  hook adds nothing). Unfenced on purpose: these are the operator's own steers, which reached the
 *  agent unfenced in the first place. */
export function renderLastingContext(constraints: readonly LastingConstraint[]): string | null {
  if (constraints.length === 0) return null;
  const items = constraints.map((c, i) => `${i + 1}. ${c.text}`);
  return [
    "LASTING OPERATOR CONSTRAINTS — earlier in this session the operator gave these by steer and " +
      "marked them lasting. The conversation was just compacted; they still apply, exactly as " +
      "written:",
    ...items,
  ].join("\n");
}
