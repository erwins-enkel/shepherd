// Pure logic of the Readiness overview (every repo at once): which list a repo is on, the order,
// the headline counts, and what a row can do about its missing checks. State and I/O live in
// `#lib/readiness-overview.svelte.ts`.
import type {
  CheckTier,
  GuardrailId,
  OverviewCheck,
  OverviewRepo,
  ReadinessFileFailure,
  ReadinessIssue,
  ReadinessOverview,
  RepoReadinessIssues,
  ScoredRepo,
} from "#lib/types.js";
import { isStaleSource, type ScoreBand } from "./readiness-view";

/** Disjoint: behind = misses a core check; core-done = misses only others; complete = nothing. */
export type RepoGroup = "behind" | "core-done" | "complete";
export const REPO_GROUPS: readonly RepoGroup[] = ["behind", "core-done", "complete"];

/** The picked "fix one check everywhere" entry. The tier is part of it: a check can be new for one
 *  stack and core for another. */
export interface CheckPick {
  id: GuardrailId;
  tier: CheckTier;
}

export function scoredRepos(o: ReadinessOverview): ScoredRepo[] {
  return o.repos.filter((r): r is ScoredRepo => r.status === "scored");
}

function repoGroup(r: ScoredRepo): RepoGroup {
  if (r.missing.core.length) return "behind";
  return r.missing.smaller.length || r.missing.new.length ? "core-done" : "complete";
}

/** Misses a core check while auto-drain or auto-merge runs it unattended. */
export function atRisk(r: ScoredRepo): boolean {
  return r.missing.core.length > 0 && (r.autoDrain || r.autoMerge);
}

export function sortRepos(repos: ScoredRepo[]): ScoredRepo[] {
  return [...repos].sort(
    (a, b) =>
      Number(atRisk(b)) - Number(atRisk(a)) || a.score - b.score || a.name.localeCompare(b.name),
  );
}

export function groupCounts(repos: ScoredRepo[]): Record<RepoGroup, number> {
  const counts: Record<RepoGroup, number> = { behind: 0, "core-done": 0, complete: 0 };
  for (const r of repos) counts[repoGroup(r)]++;
  return counts;
}

/** The rows shown: one group, or every repo missing the picked check; then the search. */
export function shownRepos(
  repos: ScoredRepo[],
  view: { group: RepoGroup; pick: CheckPick | null; query: string },
): ScoredRepo[] {
  const { group, pick } = view;
  const q = view.query.trim().toLowerCase();
  return sortRepos(
    repos.filter(
      (r) =>
        (pick ? r.missing[pick.tier].includes(pick.id) : repoGroup(r) === group) &&
        r.name.toLowerCase().includes(q),
    ),
  );
}

/** What the next minor/major release does to the main list. */
export function nextRelease(o: ReadinessOverview): { checks: GuardrailId[]; behind: number } {
  const checks = o.checks.filter((c) => c.becomesCoreNext).map((c) => c.id);
  const behind = scoredRepos(o).filter(
    (r) => r.missing.core.length > 0 || r.missing.new.some((id) => checks.includes(id)),
  ).length;
  return { checks, behind };
}

/** `2.11.0` → `2.11`: the grace period spans the minor release. */
export function minorOf(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

/** The checks at least one repo misses, by tier; the server already orders them. */
export function gapsByTier(checks: OverviewCheck[]): Record<CheckTier, OverviewCheck[]> {
  const of = (tier: CheckTier) => checks.filter((c) => c.tier === tier && c.missing > 0);
  return { new: of("new"), core: of("core"), smaller: of("smaller") };
}

/** Red/amber/green of the score ring on the per-repo Readiness tab. */
export function bandColor(band: ScoreBand): string {
  if (band === "low") return "var(--color-red)";
  return band === "fair" ? "var(--color-amber)" : "var(--color-green)";
}

export function operatorOnlyIds(checks: OverviewCheck[]): ReadonlySet<GuardrailId> {
  return new Set(checks.filter((c) => c.operatorOnly).map((c) => c.id));
}

export function issuesByPath(repos: RepoReadinessIssues[]): ReadonlyMap<string, ReadinessIssue[]> {
  return new Map(repos.map((r) => [r.path, r.issues]));
}

/** Missing checks an agent can add: the picked one, or all of them. */
export function fileableChecks(
  r: ScoredRepo,
  pick: CheckPick | null,
  operatorOnly: ReadonlySet<GuardrailId>,
): GuardrailId[] {
  const missing = [...r.missing.core, ...r.missing.smaller, ...r.missing.new];
  return missing.filter((id) => !operatorOnly.has(id) && (pick === null || id === pick.id));
}

/** What this page did for a repo in the current mode; server answers plus a lost request. */
export type RowResult =
  | { kind: "filed"; issue: ReadinessIssue; labelled: boolean }
  | { kind: "failed"; reason: ReadinessFileFailure | "request_failed" }
  | { kind: "nothing" };

export type RowState =
  /** Nothing missing. */
  | { kind: "complete" }
  /** Only operator settings are missing. */
  | { kind: "operator" }
  | { kind: "no-forge" }
  | { kind: "filing" }
  | Extract<RowResult, { kind: "filed" | "nothing" }>
  /** Every missing check has an open issue. */
  | { kind: "open"; issues: ReadinessIssue[] }
  /** Can be filed; `issues` already cover some of it, `failure` is the last attempt's. */
  | {
      kind: "ready";
      issues: ReadinessIssue[];
      failure: ReadinessFileFailure | "request_failed" | null;
    };

export function rowState(
  r: ScoredRepo,
  ctx: {
    pick: CheckPick | null;
    operatorOnly: ReadonlySet<GuardrailId>;
    issues: ReadinessIssue[];
    filing: boolean;
    result: RowResult | undefined;
  },
): RowState {
  if (repoGroup(r) === "complete") return { kind: "complete" };
  const wanted = fileableChecks(r, ctx.pick, ctx.operatorOnly);
  if (!wanted.length) return { kind: "operator" };
  if (ctx.filing) return { kind: "filing" };
  const { result } = ctx;
  if (result?.kind === "filed" || result?.kind === "nothing") return result;
  if (!r.canFile) return { kind: "no-forge" };
  const issues = ctx.issues.filter((i) => i.checks.some((id) => wanted.includes(id)));
  const covered = new Set(issues.flatMap((i) => i.checks));
  if (wanted.every((id) => covered.has(id))) return { kind: "open", issues };
  return { kind: "ready", issues, failure: result?.kind === "failed" ? result.reason : null };
}

/** How the selected repos' issues split: auto-drain starts them, or they wait in the backlog. */
export function drainSplit(repos: ScoredRepo[]): { starts: number; waits: number } {
  const starts = repos.filter((r) => r.autoDrain).length;
  return { starts, waits: repos.length - starts };
}

/** Repos whose open issues couldn't be read in full. */
export function unknownIssueCount(repos: RepoReadinessIssues[]): number {
  return repos.filter((r) => r.state === "unknown").length;
}

/** Repos whose score may miss merged work, because their remote couldn't be read. */
export function staleRepos(overview: ReadinessOverview): OverviewRepo[] {
  return overview.repos.filter((r) => r.status !== "failed" && isStaleSource(r.source));
}

/** What the Repos dialog shows while no repo is open. */
export type ReposView = "repos" | "readiness";
