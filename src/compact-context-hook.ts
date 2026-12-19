import { resolve } from "node:path";
import { shellQuote, toolGuardInterpreter } from "./tool-guard-hook";

/**
 * Wiring for the compact-context hook (issue #4590): the `SessionStart(compact)` command hook in a
 * Claude task session's `--settings` overlay, plus the host paths a bwrap membrane must bind for it
 * to exist inside the sandbox. The hook itself is `scripts/compact-context.mjs`; what it re-injects
 * is rendered by `renderLastingContext` (src/lasting-constraints.ts).
 */

const COMPACT_CONTEXT_SCRIPT = resolve(import.meta.dir, "..", "scripts", "compact-context.mjs");
/** Holds `ingressConfig`, imported by the hook as a sibling. */
const HEAVY_SLOT_RUNNER = resolve(import.meta.dir, "..", "scripts", "heavy-slot.mjs");

/** The overlay's `SessionStart` entry: one `command` hook, matcher `compact` only, so startup,
 *  resume and clear never run it. */
export function buildCompactContextFragment(
  opts: { interpreter?: string; scriptPath?: string } = {},
): { SessionStart: unknown[] } {
  const interpreter = opts.interpreter ?? toolGuardInterpreter();
  const script = opts.scriptPath ?? COMPACT_CONTEXT_SCRIPT;
  return {
    SessionStart: [
      {
        matcher: "compact",
        hooks: [
          {
            type: "command",
            command: `${shellQuote(interpreter)} ${shellQuote(script)}`,
            timeout: 10,
          },
        ],
      },
    ],
  };
}

/** Host paths the hook needs INSIDE a bwrap membrane (the interpreter is bound already). */
export function compactContextMembranePaths(): string[] {
  return [COMPACT_CONTEXT_SCRIPT, HEAVY_SLOT_RUNNER];
}
