import type { ExecutionHold } from "./types";
import { m } from "#lib/paraglide/messages.js";
import { toasts } from "#lib/toasts.svelte.js";

/** Long enough to read a two-sentence reason; not a failure, so not assertive. */
const HOLD_TOAST_MS = 12_000;

/** The operator-facing line for a delivered steer whose session the plan gate still holds (#4311). */
export function steerHoldMessage(hold: ExecutionHold): string {
  switch (hold.reason) {
    case "reviewing":
      return m.steer_hold_reviewing();
    case "changes_requested":
      return m.steer_hold_changes({
        round: hold.round ?? 0,
        cap: hold.cap ?? 0,
        findings: hold.findings ?? 0,
      });
    case "review_error":
      return m.steer_hold_review_error();
    case "awaiting_go":
      return m.steer_hold_awaiting_go();
    case "not_reviewed":
      return m.steer_hold_not_reviewed();
  }
}

/** A delivered steer reached a session that still may not execute: say why. A steer with no hold
 *  stays silent, as before. Keyed per session so repeated steers collapse into one toast. */
export function reportSteerHold(sessionId: string, hold: ExecutionHold | null): void {
  if (!hold) return;
  toasts.info(steerHoldMessage(hold), { key: `steer-hold:${sessionId}`, duration: HOLD_TOAST_MS });
}
