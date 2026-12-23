// Text the Readiness overview's desktop and phone layouts share.
import { getLocale } from "#lib/i18n.js";
import { m } from "#lib/paraglide/messages.js";
import type { GuardrailId } from "#lib/types.js";
import { guardrailTitle } from "./guardrail-titles";
import type { RepoGroup } from "./readiness-overview-view";

/** "a, b and c" in the UI's language. */
export function listText(items: string[]): string {
  return new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(items);
}

/** The checks' names; past `max` the first `max - 1` and how many more. */
export function checkNames(ids: GuardrailId[], max: number): string {
  if (ids.length <= max) return listText(ids.map(guardrailTitle));
  const names = ids.slice(0, max - 1).map(guardrailTitle);
  return m.readiness_ov_more({ names: names.join(", "), count: ids.length - names.length });
}

/** Why the repo list is empty. */
export function emptyText(ov: { query: string; group: RepoGroup; pick: unknown }): string {
  const query = ov.query.trim();
  if (query) return m.readiness_ov_empty_search({ query });
  return !ov.pick && ov.group === "behind"
    ? m.readiness_ov_empty_behind()
    : m.readiness_ov_empty_group();
}
