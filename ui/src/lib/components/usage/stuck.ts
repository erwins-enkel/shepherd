// Display helpers for the Needs you lens (#4600). Kept out of the components so their templates stay
// shallow and the mapping is unit-checkable.
import type { StuckCategory } from "#lib/types.js";
import type { TooltipExplanation } from "#lib/tooltips/content.js";
import { m } from "#lib/paraglide/messages.js";

/** A category's display name: the helper's label for a grouped steer category (data, verbatim),
 *  a localized name for every fixed key. */
export function categoryLabel(c: Pick<StuckCategory, "key" | "label">): string {
  if (c.label) return c.label;
  switch (c.key) {
    case "action_request":
      return m.usage_stuck_cat_action_request();
    case "permission":
      return m.usage_stuck_cat_permission();
    case "question":
      return m.usage_stuck_cat_question();
    case "plan":
      return m.usage_stuck_cat_plan();
    case "quota":
      return m.usage_stuck_cat_quota();
    case "stall":
      return m.usage_stuck_cat_stall();
    case "steer:other":
      return m.usage_stuck_cat_steer_other();
    case "steer:uncategorized":
      return m.usage_stuck_cat_steer_uncategorized();
    default:
      return m.usage_stuck_cat_dialog();
  }
}

/** The automation candidate a category names: the helper's for a grouped steer category, a fixed
 *  localized one for every other key. */
export function candidateText(c: Pick<StuckCategory, "key" | "automation">): string {
  if (c.automation) return c.automation;
  switch (c.key) {
    case "action_request":
      return m.usage_stuck_candidate_action_request();
    case "permission":
      return m.usage_stuck_candidate_permission();
    case "question":
      return m.usage_stuck_candidate_question();
    case "plan":
      return m.usage_stuck_candidate_plan();
    case "quota":
      return m.usage_stuck_candidate_quota();
    case "stall":
      return m.usage_stuck_candidate_stall();
    case "dialog":
      return m.usage_stuck_candidate_dialog();
    default:
      return m.usage_stuck_candidate_steer();
  }
}

/** Compact wait: `<1m`, `42m`, `3h 05m`, `2d 4h`. Em dash when unmeasured. */
export function duration(ms: number | null): string {
  if (ms == null) return "—";
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export type StuckSort = "count" | "wait";

/** The categories in `sort` order. By wait: longest total first, unmeasured last (count order). */
export function sortCategories(categories: StuckCategory[], sort: StuckSort): StuckCategory[] {
  if (sort === "count") return categories;
  return [...categories].sort((a, b) => (b.waitTotalMs ?? -1) - (a.waitTotalMs ?? -1));
}

/** A failed run's raw reason, minus the `spawn-failed:` code prefix. */
export function errorDetail(error: string | null): string | null {
  return error?.replace(/^spawn-failed:\s*/, "").trim() || null;
}

export function stuckExplanation(): TooltipExplanation {
  return {
    title: m.usage_stuck_explain_label(),
    summary: m.usage_stuck_explain_summary(),
    sections: [
      { label: m.usage_stuck_explain_counts_label(), text: m.usage_stuck_explain_counts() },
      { label: m.usage_stuck_explain_wait_label(), text: m.usage_stuck_explain_wait() },
      { label: m.usage_stuck_explain_steers_label(), text: m.usage_stuck_explain_steers() },
    ],
  };
}
