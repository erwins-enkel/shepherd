/**
 * Readiness overview, I/O half: scores every visible repo in one pass, reads which readiness
 * issues are open, and files one issue per repo. Pure logic: `readiness-overview-core.ts`.
 */
import { readdir } from "node:fs/promises";
import type { GitForge, Issue } from "./forge/types";
import { mapBounded } from "./map-bounded";
import { scanReadiness, type GuardrailId } from "./readiness";
import {
  aggregateChecks,
  beforeScore,
  coveredChecks,
  isOperatorOnly,
  missingByTier,
  newVersions,
  renderReadinessIssue,
  tierChecks,
  type MissingChecks,
  type OverviewCheck,
  type TieredCheck,
} from "./readiness-overview-core";
import {
  isStaleSource,
  resolveScanSources,
  withSourceFiles,
  type RefreshOptions,
  type ScanSource,
} from "./readiness-source";
import type { RepoConfig } from "./store";
import { isTrustedAssociation } from "./untrusted";

/** Repos scanned at once; each scan spawns a few local git reads. */
const SCAN_CONCURRENCY = 6;
/** Repos talked to on their forge at once. */
const FORGE_CONCURRENCY = 4;

export interface OverviewRepoInput {
  /** The path the client keys the repo by. */
  path: string;
  name: string;
  /** Realpath: the repo-config key and the directory scanned. */
  dir: string;
}

export interface OverviewDeps {
  version: string;
  repoConfig: (
    dir: string,
  ) => Pick<
    RepoConfig,
    | "checkCommand"
    | "protectedPathsEnabled"
    | "protectedPaths"
    | "autoDrainEnabled"
    | "autoMergeEnabled"
    | "draftMode"
    | "autoLabel"
  >;
  resolveForge: (dir: string) => GitForge | null;
  /** How the repos are refreshed before scanning; for tests. */
  refresh?: RefreshOptions;
}

interface RepoRef {
  path: string;
  name: string;
}

export interface ScoredRepo extends RepoRef {
  status: "scored";
  /** What was scored. */
  source: ScanSource;
  score: number;
  /** The score without the currently new checks. */
  before: number;
  missing: MissingChecks;
  autoDrain: boolean;
  /** Effective: draft mode never merges. */
  autoMerge: boolean;
  autoLabel: string;
  /** False without a forge that can take an issue (none, a fork, lightweight). */
  canFile: boolean;
}

export type OverviewRepo =
  | ScoredRepo
  /** No supported stack, so there is nothing to score. */
  | (RepoRef & { status: "not_scored"; source: ScanSource })
  | (RepoRef & { status: "failed" });

export interface ReadinessOverview {
  version: string;
  /** Releases whose checks are currently new. */
  newVersions: string[];
  checks: OverviewCheck[];
  repos: OverviewRepo[];
}

/** The forge issues can be filed on, or null: none, a fork (its issues aren't the operator's),
 *  lightweight, or a host without issue creation. */
function filingForge(forge: GitForge | null): GitForge | null {
  return forge?.createIssue && !forge.isFork && !forge.isLightweight ? forge : null;
}

/** What to scan of each repo, refreshed from its remote; null where that failed. */
function sourcesOf(repos: OverviewRepoInput[], deps: OverviewDeps): Promise<(ScanSource | null)[]> {
  return resolveScanSources(
    repos.map(({ dir }) => ({ dir, forge: deps.resolveForge(dir) })),
    deps.refresh,
  );
}

/** Scan one repo as `source` has it. Throws when its files can't be read: the analyzer would call
 *  that "no supported stack". */
async function scanTiered(dir: string, source: ScanSource, deps: OverviewDeps) {
  if (source.kind === "checkout") await readdir(dir);
  const scan = await withSourceFiles(dir, source, (files) =>
    scanReadiness(dir, deps.repoConfig(dir), files),
  );
  return { scan, checks: tierChecks(scan.report.checks, scan.since, deps.version) };
}

async function overviewRepo(
  repo: OverviewRepoInput,
  source: ScanSource | null,
  deps: OverviewDeps,
): Promise<{ row: OverviewRepo; checks: TieredCheck[] }> {
  const ref = { path: repo.path, name: repo.name };
  if (!source) return { row: { ...ref, status: "failed" }, checks: [] }; // already logged
  try {
    const { scan, checks } = await scanTiered(repo.dir, source, deps);
    if (!scan.report.applicable)
      return { row: { ...ref, status: "not_scored", source }, checks: [] };
    const cfg = deps.repoConfig(repo.dir);
    const row: ScoredRepo = {
      ...ref,
      status: "scored",
      source,
      score: scan.report.score,
      before: beforeScore(checks),
      missing: missingByTier(checks),
      autoDrain: cfg.autoDrainEnabled,
      autoMerge: cfg.autoMergeEnabled && !cfg.draftMode,
      autoLabel: cfg.autoLabel,
      canFile: filingForge(deps.resolveForge(repo.dir)) !== null,
    };
    return { row, checks };
  } catch (e) {
    console.error(`[readiness-overview] scan of ${repo.path} failed:`, e);
    return { row: { ...ref, status: "failed" }, checks: [] };
  }
}

export async function readinessOverview(
  repos: OverviewRepoInput[],
  deps: OverviewDeps,
): Promise<ReadinessOverview> {
  const sources = await sourcesOf(repos, deps);
  const scans = await mapBounded(
    repos.map((repo, i) => ({ repo, source: sources[i] ?? null })),
    SCAN_CONCURRENCY,
    ({ repo, source }) => overviewRepo(repo, source, deps),
  );
  const checks = aggregateChecks(
    scans.map((s) => s.checks),
    deps.version,
  );
  return {
    version: deps.version,
    newVersions: newVersions(checks),
    checks,
    repos: scans.map((s) => s.row),
  };
}

/** An open issue that already asks for some checks. */
export interface ReadinessIssue {
  number: number;
  url: string;
  checks: GuardrailId[];
}

/** The marker is plain text anyone may put in an issue on a public repo, where it would keep
 *  Shepherd from filing. So an issue is dropped when its author is known to have no standing. An
 *  author whose standing can't be determined (Gitea reports none; a failed read) keeps the issue:
 *  a duplicate is worse than an issue shown to the operator, who can judge it. */
async function dropStrangers(forge: GitForge, issues: Issue[]): Promise<Issue[]> {
  const me = (await forge.currentUser?.())?.toLowerCase();
  // Without the own login, any author could be the operator.
  if (!me) return issues;
  const keep = await mapBounded(issues, FORGE_CONCURRENCY, async (i) => {
    if (i.author?.toLowerCase() === me) return true;
    // GitHub's REST listing carries the association, its `gh` listing doesn't.
    const association =
      i.authorAssociation ?? (await forge.getIssue?.(i.number))?.authorAssociation;
    return association === undefined || isTrustedAssociation(association);
  });
  return issues.filter((_, n) => keep[n]);
}

async function readinessIssues(
  forge: GitForge,
): Promise<{ issues: ReadinessIssue[]; complete: boolean }> {
  // A forge that can't say whether its listing is whole counts as incomplete.
  const listing = forge.listOpenIssuesFresh
    ? await forge.listOpenIssuesFresh()
    : { issues: await forge.listIssues(), complete: false };
  const marked = listing.issues.filter((i) => coveredChecks(i.body).length > 0);
  const kept = marked.length ? await dropStrangers(forge, marked) : [];
  return {
    issues: kept.map((i) => ({ number: i.number, url: i.url, checks: coveredChecks(i.body) })),
    complete: listing.complete,
  };
}

export interface RepoReadinessIssues {
  path: string;
  /** `unknown`: the listing failed or may be cut off, so a missing issue proves nothing. Issues
   *  that were found are still listed. */
  state: "ok" | "unknown";
  issues: ReadinessIssue[];
}

/** Open readiness issues of every repo that can take one. */
export async function openReadinessIssues(
  repos: OverviewRepoInput[],
  deps: Pick<OverviewDeps, "resolveForge">,
): Promise<RepoReadinessIssues[]> {
  const targets = repos.flatMap((r) => {
    const forge = filingForge(deps.resolveForge(r.dir));
    return forge ? [{ path: r.path, forge }] : [];
  });
  return mapBounded(targets, FORGE_CONCURRENCY, async ({ path, forge }) => {
    try {
      const { issues, complete } = await readinessIssues(forge);
      return { path, state: complete ? "ok" : "unknown", issues };
    } catch (e) {
      console.warn(`[readiness-overview] issue listing for ${path} failed:`, e);
      return { path, state: "unknown", issues: [] };
    }
  });
}

export type FileFailure =
  "scan_failed" | "issue_list_failed" | "issue_list_incomplete" | "create_failed";

export type FileResult = { path: string } & (
  | {
      status: "filed";
      issue: ReadinessIssue;
      /** Whether the auto-drain label was added; without it auto-drain never picks the issue up. */
      labelled: boolean;
    }
  | { status: "already_open"; issues: ReadinessIssue[] }
  | { status: "failed"; reason: FileFailure }
  | { status: "no_forge" }
  /** The re-scan found nothing an agent could add. */
  | { status: "nothing_to_file" }
);

type Outcome = FileResult extends infer R ? (R extends unknown ? Omit<R, "path"> : never) : never;

const failed = (reason: FileFailure, path: string, e?: unknown): Outcome => {
  console.error(`[readiness-overview] filing for ${path}: ${reason}`, ...(e ? [e] : []));
  return { status: "failed", reason };
};

/** Tail of each forge repo's filing chain: list-then-create must not interleave with itself. */
const filing = new Map<string, Promise<unknown>>();

async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (filing.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {}); // best-effort: the caller gets the error from `run`; the tail only orders
  filing.set(key, tail);
  try {
    return await run;
  } finally {
    if (filing.get(key) === tail) filing.delete(key);
  }
}

async function addLabel(forge: GitForge, issue: number, label: string): Promise<boolean> {
  if (!forge.addIssueLabel) return false;
  try {
    await forge.addIssueLabel(issue, label);
    return true;
  } catch (e) {
    console.warn(`[readiness-overview] label ${label} on #${issue} failed:`, e);
    return false;
  }
}

/** Re-scan, look for open issues, file what neither the repo nor an open issue covers. Refuses a
 *  source that may lack merged work: it could ask for checks the repo already has. */
async function fileForRepo(
  repo: OverviewRepoInput,
  forge: GitForge,
  source: ScanSource | null,
  check: GuardrailId | null,
  deps: OverviewDeps,
): Promise<Outcome> {
  if (!source || isStaleSource(source)) return failed("scan_failed", repo.path);
  let scanned: Awaited<ReturnType<typeof scanTiered>>;
  try {
    scanned = await scanTiered(repo.dir, source, deps);
  } catch (e) {
    return failed("scan_failed", repo.path, e);
  }
  const { core, smaller, new: fresh } = missingByTier(scanned.checks);
  const wanted = [...core, ...smaller, ...fresh].filter(
    (id) => !isOperatorOnly(id) && (check === null || id === check),
  );
  if (!wanted.length) return { status: "nothing_to_file" };

  let open: Awaited<ReturnType<typeof readinessIssues>>;
  try {
    open = await readinessIssues(forge);
  } catch (e) {
    return failed("issue_list_failed", repo.path, e);
  }
  const covered = new Set(open.issues.flatMap((i) => i.checks));
  const rest = wanted.filter((id) => !covered.has(id));
  if (!rest.length) {
    const issues = open.issues.filter((i) => i.checks.some((id) => wanted.includes(id)));
    return { status: "already_open", issues };
  }
  if (!open.complete) return failed("issue_list_incomplete", repo.path);

  const { scan } = scanned;
  let created: { number: number; url: string };
  try {
    created = await forge.createIssue!(
      renderReadinessIssue(rest, scan.prescribe(new Set(rest)), scan.label),
    );
  } catch (e) {
    return failed("create_failed", repo.path, e);
  }
  const labelled = await addLabel(forge, created.number, deps.repoConfig(repo.dir).autoLabel);
  return {
    status: "filed",
    issue: { number: created.number, url: created.url, checks: rest },
    labelled,
  };
}

/** File one issue per repo — for `check` only, or for everything missing. */
export async function fileReadinessIssues(
  repos: OverviewRepoInput[],
  check: GuardrailId | null,
  deps: OverviewDeps,
): Promise<FileResult[]> {
  const targets = repos.map((repo) => ({ repo, forge: filingForge(deps.resolveForge(repo.dir)) }));
  // Every repo is refreshed before the first one files, so slow forge calls can't use up the time
  // another repo's refresh has.
  const fileable = targets.flatMap(({ repo, forge }) => (forge ? [repo] : []));
  const sources = await sourcesOf(fileable, deps);
  const sourceOf = new Map(fileable.map((repo, i) => [repo, sources[i] ?? null]));
  return mapBounded(targets, FORGE_CONCURRENCY, async ({ repo, forge }) => {
    if (!forge) return { path: repo.path, status: "no_forge" };
    const key = forge.slug ? `${forge.kind} ${forge.slug.toLowerCase()}` : repo.dir;
    const source = sourceOf.get(repo) ?? null;
    const outcome = await serialized(key, () => fileForRepo(repo, forge, source, check, deps));
    return { path: repo.path, ...outcome };
  });
}
