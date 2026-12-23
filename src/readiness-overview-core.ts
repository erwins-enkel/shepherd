/**
 * Readiness overview, pure half: which checks are new, core or smaller, the score without the new
 * ones, the per-check totals, and the issue that asks for missing checks. I/O lives in
 * `readiness-overview.ts`.
 *
 * A check is new through the whole minor release that introduced it (patches included), so a raised
 * bar doesn't put a repo on the main list the day it ships. After that, weight decides.
 */
import { isGuardrailId, scoreOf, type GuardrailId, type GuardrailSince } from "./readiness";
import type { GuardrailCheck } from "./readiness";

/** A counted check of at least this weight is core. */
const CORE_WEIGHT = 8;

/** Guardrails only the operator can change in Shepherd's settings — never filed as agent work. */
const OPERATOR_ONLY: ReadonlySet<GuardrailId> = new Set<GuardrailId>(["protected_paths"]);

export function isOperatorOnly(id: GuardrailId): boolean {
  return OPERATOR_ONLY.has(id);
}

export type CheckTier = "core" | "smaller" | "new";

/** Negative when `a`'s major.minor is older than `b`'s, 0 when equal, positive when newer. */
function compareMinor(a: string, b: string): number {
  const [am = 0, an = 0] = a.split(".").map(Number);
  const [bm = 0, bn = 0] = b.split(".").map(Number);
  return am - bm || an - bn;
}

/** Whether a check still has its grace period while `version` runs. */
export function isNewCheck(since: GuardrailSince, version: string): boolean {
  return since !== "baseline" && compareMinor(since, version) >= 0;
}

export function checkTier(weight: number, since: GuardrailSince, version: string): CheckTier {
  if (isNewCheck(since, version)) return "new";
  return weight >= CORE_WEIGHT ? "core" : "smaller";
}

/** A new check that turns core with the next minor/major. One that isn't released yet (on `main`,
 *  ahead of `version`) still has its own release to go through first. */
export function becomesCoreNext(weight: number, since: GuardrailSince, version: string): boolean {
  return weight >= CORE_WEIGHT && isNewCheck(since, version) && compareMinor(since, version) === 0;
}

export interface TieredCheck extends GuardrailCheck {
  since: GuardrailSince;
  tier: CheckTier;
}

export function tierChecks(
  checks: GuardrailCheck[],
  since: ReadonlyMap<GuardrailId, GuardrailSince>,
  version: string,
): TieredCheck[] {
  return checks.map((c) => {
    const s = since.get(c.id);
    if (!s) throw new Error(`readiness: no introducing release for ${c.id}`);
    return { ...c, since: s, tier: checkTier(c.weight, s, version) };
  });
}

/** The score as it would be without the currently new checks. */
export function beforeScore(checks: TieredCheck[]): number {
  return scoreOf(checks.filter((c) => c.tier !== "new"));
}

export type MissingChecks = Record<CheckTier, GuardrailId[]>;

/** Missing checks per tier, highest weight first. */
export function missingByTier(checks: TieredCheck[]): MissingChecks {
  const out: MissingChecks = { core: [], smaller: [], new: [] };
  for (const c of [...checks].sort((a, b) => b.weight - a.weight))
    if (!c.present) out[c.tier].push(c.id);
  return out;
}

/** One check across all scored repos. Keyed by tier + id: a check later ported to another stack
 *  can be new there and core elsewhere. */
export interface OverviewCheck {
  id: GuardrailId;
  tier: CheckTier;
  weight: number;
  since: GuardrailSince;
  becomesCoreNext: boolean;
  operatorOnly: boolean;
  /** Scored repos the check applies to, and how many of them miss it. */
  applicable: number;
  missing: number;
}

export function aggregateChecks(repos: TieredCheck[][], version: string): OverviewCheck[] {
  const byKey = new Map<string, OverviewCheck>();
  for (const c of repos.flat()) {
    const key = `${c.tier}:${c.id}`;
    const row = byKey.get(key) ?? {
      id: c.id,
      tier: c.tier,
      weight: c.weight,
      since: c.since,
      becomesCoreNext: becomesCoreNext(c.weight, c.since, version),
      operatorOnly: isOperatorOnly(c.id),
      applicable: 0,
      missing: 0,
    };
    row.applicable++;
    if (!c.present) row.missing++;
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => b.missing - a.missing || b.weight - a.weight);
}

/** The releases whose checks are currently new, oldest first. */
export function newVersions(checks: OverviewCheck[]): string[] {
  const versions = checks.filter((c) => c.tier === "new").map((c) => c.since);
  return [...new Set<string>(versions)].sort(compareMinor);
}

const MARKER_RE = /<!-- shepherd:readiness-checks: ([a-z0-9_, ]*) -->/g;

/** Hidden line in a filed issue naming the checks it covers, so they aren't filed twice. */
export function checksMarker(ids: GuardrailId[]): string {
  return `<!-- shepherd:readiness-checks: ${ids.join(",")} -->`;
}

/** The checks an issue body says it covers; [] for any other issue. */
export function coveredChecks(body: string): GuardrailId[] {
  const ids = [...body.matchAll(MARKER_RE)].flatMap((m) => m[1]!.split(",").map((s) => s.trim()));
  return [...new Set(ids.filter(isGuardrailId))];
}

export function renderReadinessIssue(
  ids: GuardrailId[],
  prescription: string,
  label: (id: GuardrailId) => string,
): { title: string; body: string } {
  const title =
    ids.length === 1
      ? `Add missing readiness check: ${label(ids[0]!).replaceAll("`", "")}`
      : `Add ${ids.length} missing readiness checks`;
  const body = [
    "Shepherd's readiness check found guardrails this repo doesn't have yet. Add each one below; highest leverage first.",
    "",
    "## Missing checks",
    "",
    prescription,
    "",
    "## Done when",
    "",
    "- Every check listed above is in place, and the repo's own checks pass.",
    "- Existing configuration is extended, not replaced.",
    "",
    checksMarker(ids),
  ].join("\n");
  return { title, body };
}
