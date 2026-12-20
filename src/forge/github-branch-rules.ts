/**
 * Pure extraction of Readiness forge facts (#3106, #4595) from GitHub's REST shapes: the
 * default branch's active rules (`rules/branches/{branch}`), classic branch protection
 * (`branches/{branch}/protection`), ruleset bypass lists and environment branch policies.
 * `GithubForge` does the reads; this file only maps them.
 */
import type { ForgeEnvironment, RequiredCheckSource } from "./types";

/** GitHub Actions' app id: a required check pinned to it can only be reported by a workflow. */
export const ACTIONS_APP_ID = 15368;

/** One entry of `GET repos/{o}/{r}/rules/branches/{branch}`. */
export interface GhBranchRule {
  type?: string;
  ruleset_id?: number;
  parameters?: {
    required_status_checks?: { context?: string; integration_id?: number }[];
    dismiss_stale_reviews_on_push?: boolean;
  };
}

/** The parts of `GET repos/{o}/{r}/branches/{branch}/protection` the checks read. */
export interface GhProtection {
  enforce_admins?: { enabled?: boolean };
  required_status_checks?: {
    contexts?: string[];
    checks?: { context?: string; app_id?: number | null }[];
  };
  required_pull_request_reviews?: {
    dismiss_stale_reviews?: boolean;
    bypass_pull_request_allowances?: {
      users?: { login?: string }[];
      teams?: { slug?: string }[];
      apps?: { slug?: string }[];
    };
  };
}

/** GitHub's "any app" sentinel (and absence) both mean unpinned. */
function appId(v: unknown): number | null {
  return typeof v === "number" && v > 0 ? v : null;
}

/** Required checks from active rules plus classic protection (null = unprotected). */
export function requiredCheckSources(
  rules: GhBranchRule[],
  classic: GhProtection | null,
): RequiredCheckSource[] {
  const fromRules = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => r.parameters?.required_status_checks ?? [])
    .flatMap((c) => (c.context ? [{ context: c.context, appId: appId(c.integration_id) }] : []));
  const rsc = classic?.required_status_checks;
  const fromClassic = rsc?.checks
    ? rsc.checks.flatMap((c) => (c.context ? [{ context: c.context, appId: appId(c.app_id) }] : []))
    : (rsc?.contexts ?? []).map((context) => ({ context, appId: null }));
  return [...fromRules, ...fromClassic];
}

/** Distinct ids of the rulesets behind the active rules. */
export function rulesetIds(rules: GhBranchRule[]): number[] {
  return [
    ...new Set(rules.flatMap((r) => (typeof r.ruleset_id === "number" ? [r.ruleset_id] : []))),
  ];
}

/** A ruleset's bypass actors as identifiers; null when the list was withheld (needs edit rights). */
export function rulesetBypass(ruleset: unknown): string[] | null {
  const actors = (ruleset as { bypass_actors?: unknown } | null)?.bypass_actors;
  if (!Array.isArray(actors)) return null;
  return actors.map((a: { actor_type?: unknown; actor_id?: unknown }) => {
    const type = typeof a.actor_type === "string" ? a.actor_type : "unknown";
    return a.actor_id === null || a.actor_id === undefined ? type : `${type}#${String(a.actor_id)}`;
  });
}

/** Who may bypass classic protection: admins (when not enforced) and PR-review allowances. */
export function classicBypass(classic: GhProtection | null): string[] {
  if (!classic) return [];
  const out = classic.enforce_admins?.enabled === true ? [] : ["enforce_admins"];
  const allow = classic.required_pull_request_reviews?.bypass_pull_request_allowances;
  for (const u of allow?.users ?? []) if (u.login) out.push(`User:${u.login}`);
  for (const t of allow?.teams ?? []) if (t.slug) out.push(`Team:${t.slug}`);
  for (const a of allow?.apps ?? []) if (a.slug) out.push(`App:${a.slug}`);
  return out;
}

/** Some active rule dismisses stale approvals on push. */
export function dismissesStaleReviews(
  rules: GhBranchRule[],
  classic: GhProtection | null,
): boolean {
  return (
    rules.some(
      (r) => r.type === "pull_request" && r.parameters?.dismiss_stale_reviews_on_push === true,
    ) || classic?.required_pull_request_reviews?.dismiss_stale_reviews === true
  );
}

/** One entry of `GET repos/{o}/{r}/environments`. */
export interface GhEnvironment {
  name?: string;
  deployment_branch_policy?: {
    protected_branches?: boolean;
    custom_branch_policies?: boolean;
  } | null;
}

/** An environment's policy without the custom list (`null` = it needs the custom policies). */
export function basePolicy(env: GhEnvironment): ForgeEnvironment["branchPolicy"] | null {
  const p = env.deployment_branch_policy;
  if (!p) return "all";
  if (p.protected_branches) return "protected";
  return p.custom_branch_policies ? null : "all";
}

/** `GET …/environments/{name}/deployment-branch-policies` → custom policies. */
export function customPolicies(body: unknown): { name: string; type: "branch" | "tag" }[] {
  const list = (body as { branch_policies?: { name?: unknown; type?: unknown }[] } | null)
    ?.branch_policies;
  return (list ?? []).flatMap((p) =>
    typeof p.name === "string"
      ? [{ name: p.name, type: p.type === "tag" ? ("tag" as const) : ("branch" as const) }]
      : [],
  );
}
