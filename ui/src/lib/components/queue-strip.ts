import type { AgentProvider, AutoMergeStatus, DrainStatus, RepoEntry, Session } from "../types";
import { m } from "#lib/paraglide/messages.js";
import { sortBlocked, type BlockState } from "../triage";
import { displayStatus } from "../display-status";
import { bootstrapMissingLabel } from "./readiness-greenfield-view";
import { providerLabel } from "#lib/reviewer-env.js";
import { checkoutSlug, projectFilterKey, projectKeySlug } from "#lib/remote-sessions.js";
import { capabilityList } from "#lib/placement.js";

/** Enabled drains only, sorted by repo path — the per-repo drain lookup feeding repoChipRows. */
export function enabledDrains(drain: Record<string, DrainStatus>): DrainStatus[] {
  return Object.values(drain)
    .filter((d) => d.enabled)
    .sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** One chip in the horizontal repo-filter rail: one entry per repo with ≥1 live
 *  (non-archived) session, on this machine or another. */
export interface RepoChip {
  /** The repo-filter key: a checkout's path, or `project:<slug>` (`projectFilterKey`) for a
   *  project only other machines have checked out. */
  repoPath: string;
  /** Count of this repo's live (non-archived) sessions, on every machine. */
  count: number;
  /** Enabled drain for this repo, or null. */
  drain: DrainStatus | null;
}

type ChipRepo = Pick<RepoEntry, "path" | "realPath" | "remoteSlug" | "originSlug">;

/**
 * One chip per repo that currently has ≥1 live session (any status EXCEPT "archived").
 * Sourced from the unfiltered herd `sessions` so the repo filter can scope to
 * idle/blocked/done repos too. Enriched with the repo's enabled drain. Sorted by repoPath.
 *
 * Sessions mirrored from connected machines (`remote`, #2762) count where the repo filter shows
 * them (`inRepoFilter`, by project slug): on every chip of a local checkout of their project, or,
 * while none has one, on a chip for its first checkout by realpath. A project no checkout here
 * has gets a chip keyed `project:<slug>`; a session without a known project gets none.
 */
export function repoChipRows(
  sessions: readonly Session[],
  drain: Record<string, DrainStatus>,
  remote: readonly Session[] = [],
  repos: readonly ChipRepo[] = [],
): RepoChip[] {
  const countByRepo = new Map<string, number>();
  const add = (key: string) => countByRepo.set(key, (countByRepo.get(key) ?? 0) + 1);
  for (const s of sessions) if (s.status !== "archived") add(s.repoPath);
  const local = new Set(countByRepo.keys());
  for (const s of remote) {
    if (s.status === "archived" || !s.remoteSlug) continue;
    for (const key of mirroredChipKeys(s.remoteSlug, repos, local)) add(key);
  }
  if (countByRepo.size === 0) return [];

  const drains = new Map(enabledDrains(drain).map((d) => [d.repoPath, d]));

  return [...countByRepo.entries()]
    .map(([repoPath, count]) => ({ repoPath, count, drain: drains.get(repoPath) ?? null }))
    .sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** The chips a mirrored session of project `slug` counts on: see `repoChipRows`. */
function mirroredChipKeys(
  slug: string,
  repos: readonly ChipRepo[],
  local: ReadonlySet<string>,
): string[] {
  const checkouts = checkoutsOf(slug, repos).sort((a, b) => a.realPath.localeCompare(b.realPath));
  if (checkouts.length === 0) return [projectFilterKey(slug)];
  const live = new Set(checkouts.flatMap((r) => [r.realPath, r.path]).filter((p) => local.has(p)));
  return live.size > 0 ? [...live] : [checkouts[0]!.realPath];
}

/** This machine's checkouts of project `slug`, matched by `checkoutSlug`, ignoring case. */
function checkoutsOf(slug: string, repos: readonly ChipRepo[]): ChipRepo[] {
  const lower = slug.toLowerCase();
  return repos.filter((r) => checkoutSlug(r)?.toLowerCase() === lower);
}

/**
 * The chip that now stands for a `project:<slug>` key: the first in `chips` keyed by a checkout of
 * that project here (raw path or realpath) — once the repo list learns of a checkout made after
 * the page loaded, its project's chip re-keys to it. Null while none does, or for a checkout path.
 */
export function projectChipKey(
  key: string,
  chips: readonly RepoChip[],
  repos: readonly ChipRepo[],
): string | null {
  const slug = projectKeySlug(key);
  if (slug === null) return null;
  const paths = new Set(checkoutsOf(slug, repos).flatMap((r) => [r.path, r.realPath]));
  return chips.find((c) => paths.has(c.repoPath))?.repoPath ?? null;
}

/**
 * Chip keys the repo list cannot place — a project key (no checkout of it known here) or a path no
 * entry names. Either may mean a checkout appeared since the list was read.
 */
export function unplacedChipKeys(chips: readonly RepoChip[], repos: readonly ChipRepo[]): string[] {
  const known = new Set(repos.flatMap((r) => [r.path, r.realPath]));
  return chips
    .map((c) => c.repoPath)
    .filter((key) => projectKeySlug(key) !== null || !known.has(key));
}

/** Shared frozen empty repo filter — the default for every `repoFilter?: ReadonlySet<string>`
 *  prop. Frozen + read-only-typed so no consumer can mutate a shared instance. */
export const EMPTY_REPO_FILTER: ReadonlySet<string> = Object.freeze(new Set<string>());

/** Next herd repo filter after clicking a chip. `additive` (Shift held) toggles `repoPath`
 *  in/out of the current multi-selection; a plain click resets to just `repoPath`, or clears
 *  the filter when `repoPath` is already the sole selection (preserving the toggle-off gesture).
 *  Pure — returns a fresh Set; the page wraps it in a SvelteSet to assign. */
export function nextRepoFilter(
  current: ReadonlySet<string>,
  repoPath: string,
  additive: boolean,
): Set<string> {
  if (additive) {
    const next = new Set(current);
    if (next.has(repoPath)) next.delete(repoPath);
    else next.add(repoPath);
    return next;
  }
  if (current.size === 1 && current.has(repoPath)) return new Set();
  return new Set([repoPath]);
}

/** The chip rail renders when ≥2 repos have a live session (real filtering need), OR when
 *  a still-live selected repo remains — so a filter stays visible and can be toggled off,
 *  even after all other repos leave the herd. */
export function chipRailVisible(chips: RepoChip[], repoFilter: ReadonlySet<string>): boolean {
  return (
    chips.length >= 2 || (repoFilter.size > 0 && chips.some((c) => repoFilter.has(c.repoPath)))
  );
}

/** Whether a chip carries drain telemetry worth showing on its own detail line.
 *  An enabled but idle drain (nothing in flight, queued or paused) says nothing worth
 *  a band of vertical space, so it is hidden too. */
export function chipHasTelemetry(chip: RepoChip): boolean {
  const d = chip.drain;
  return (
    d !== null &&
    (d.inFlight > 0 ||
      d.queued > 0 ||
      d.paused ||
      !!d.claimDiagnostics?.length ||
      !!d.claimDiagnosticsFailed ||
      !!d.configFetchFailing)
  );
}

/** #4303: the repo's rules fetch keeps failing — how often, and when it is retried. */
export function configFetchText(d: DrainStatus): string | null {
  const failing = d.configFetchFailing;
  if (!failing) return null;
  const time = new Date(failing.retryAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  return m.drain_config_fetch_failing({ failures: failing.failures, time });
}

/** Selected repos that no longer have any live session (no chip) — a filter on a vanished
 *  repo would strand it in the set, so the page prunes exactly these (not the whole set). */
export function staleFilterRepos(repoFilter: ReadonlySet<string>, chips: RepoChip[]): string[] {
  if (repoFilter.size === 0) return [];
  const live = new Set(chips.map((c) => c.repoPath));
  return [...repoFilter].filter((path) => !live.has(path));
}

/** Whether the herd's repo filter should follow a just-started task onto its repo.
 *  A new task lands in `repoPath`; if a filter is active but does NOT include that repo the
 *  task would be hidden behind the stale filter — so follow it (reset to that repo). An empty
 *  filter ("all repos") already shows the task, and a filter already covering `repoPath`
 *  needs no change. */
export function shouldFollowFilterToRepo(
  repoFilter: ReadonlySet<string>,
  repoPath: string,
): boolean {
  return repoFilter.size > 0 && !repoFilter.has(repoPath);
}

/** Follow the repo filter onto `repoPath` for a session jump: when an active filter would
 *  otherwise hide a session in that repo, collapse the filter to just that repo (mutating
 *  `repoFilter` IN PLACE — the live SvelteSet is reactive) and return true; otherwise a
 *  no-op returning false (empty filter = "all repos", or the repo is already covered).
 *  Shared decision behind both the new-task follow (selectNewSession) and the command-bar
 *  session select, so the two can't drift. Callers arm their follow latches on a true return. */
export function followRepoFilter(repoFilter: Set<string>, repoPath: string): boolean {
  if (!shouldFollowFilterToRepo(repoFilter, repoPath)) return false;
  for (const p of [...repoFilter]) if (p !== repoPath) repoFilter.delete(p);
  repoFilter.add(repoPath);
  return true;
}

/**
 * The session the terminal should re-target onto after the user picks a repo chip.
 * Narrowing the herd to a repo would otherwise leave the terminal on whatever session
 * was selected before — now in a *different* repo than the visible list. This chooses,
 * within the chosen repo: a session waiting on the user's answer (oldest-blocked first,
 * excluding working-while-blocked, which is actively running not waiting), else the first
 * active (running) session, else the first session in the repo. A repo only other machines
 * still run picks among its mirrored sessions (`mirrored.sessions`, the caller's
 * `inRepoFilter` of this repo) the same way, by their last update. Returns null when nothing
 * should change — the user is already on a session in this repo (local, or the mirrored
 * `mirrored.selectedId`), the repo has no session, or the best target is already selected.
 */
export function pickRepoSwitchTarget(
  repoFilter: string,
  sessions: Session[],
  blocks: Record<string, BlockState>,
  workingBlocked: Record<string, boolean>,
  selected: Session | null,
  backgroundBusy: Record<string, boolean> = {},
  mirrored: { sessions: readonly Session[]; selectedId: string | null } = {
    sessions: [],
    selectedId: null,
  },
): string | null {
  if (selected && selected.repoPath === repoFilter) return null;
  if (mirrored.sessions.some((s) => s.id === mirrored.selectedId)) return null;
  const inRepo = sessions.filter((s) => s.repoPath === repoFilter);
  if (inRepo.length === 0) return pickMirroredTarget(mirrored.sessions);
  const waiting = sortBlocked(inRepo, blocks).find((e) => !workingBlocked[e.session.id])?.session;
  const active = inRepo.find((s) => displayStatus(s, workingBlocked, backgroundBusy) === "running");
  const next = waiting ?? active ?? inRepo[0];
  return next.id !== selected?.id ? next.id : null;
}

/** `pickRepoSwitchTarget` among mirrored sessions: no block reasons or times are mirrored, so the
 *  longest unchanged blocked one (not shelved) waits longest. */
function pickMirroredTarget(remote: readonly Session[]): string | null {
  const waiting = remote
    .filter((s) => !s.shelved && displayStatus(s, {}) === "blocked")
    .sort((a, b) => a.updatedAt - b.updatedAt)[0];
  const active = remote.find((s) => displayStatus(s, {}) === "running");
  return (waiting ?? active ?? remote[0])?.id ?? null;
}

/** Whether the `queued` indicator is an interactive trigger (opens the queue
 *  popover) rather than inert text — true only when something is actually queued. */
export function queueOpenable(d: DrainStatus): boolean {
  return d.queued > 0;
}

/** Active (non-idle) merge-train statuses, sorted by repoPath. */
export function activeMergeTrain(autoMerge: Record<string, AutoMergeStatus>): AutoMergeStatus[] {
  return Object.values(autoMerge)
    .filter((s) => s.state !== null && s.state !== undefined)
    .sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** Whether the merge-train state is an attention/error state (vs active/in-progress). */
export function mergeTrainIsAttention(state: string): boolean {
  return (
    state === "merge_error" ||
    state === "rebase_cap" ||
    state === "stacked" ||
    state === "migrations"
  );
}

/**
 * Localized label for a merge-train state code.
 * Returns an empty string for null/undefined (idle) — callers should guard before rendering.
 */
export function mergeTrainLabel(state: string | null | undefined): string {
  switch (state) {
    case "merging":
      return m.automerge_state_merging();
    case "rebasing":
      return m.automerge_state_rebasing();
    case "merge_error":
      return m.automerge_state_merge_error();
    case "rebase_cap":
      return m.automerge_state_rebase_cap();
    case "stacked":
      return m.automerge_state_stacked();
    case "stack_untested":
      return m.automerge_state_stack_untested();
    case "migrations":
      return m.automerge_state_migrations();
    default:
      return "";
  }
}

/** A `bootstrap_incomplete` hold's comma-joined detail ("P2,P3,P4,ci_on_main") as a readable list —
 *  phases verbatim, greenfield must-haves (#3107) by their localized title. */
export function bootstrapMissingText(detail: string): string {
  return detail.split(",").filter(Boolean).map(bootstrapMissingLabel).join(", ");
}

/** A `sandbox_provider_unconfined` hold's detail (the CLI id, #3452) as its display name. */
export function holdCliLabel(detail: string): string {
  return providerLabel(detail as AgentProvider);
}

/** The requirements a `no_suitable_machine` hold names ("xcode, sdk:ios"), in words. */
export function holdNeedsLabel(detail: string): string {
  return capabilityList(
    detail
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean),
  );
}

/** #3452: banner lines for the spawn gates — the next spawn's sandbox, CLI, host or target repo
 *  refuses unattended work. `detail` is the profile (implied by the code), the CLI or the repo.
 *  The next spawn belongs on another machine that cannot take it now: `detail` is that machine's
 *  name, or the requirements no machine meets. */
const SPAWN_GATE_PAUSED: Record<string, (detail: string) => string> = {
  sandbox_interactive: () => m.drain_paused_sandbox_interactive(),
  sandbox_provider_unconfined: (cli) => m.drain_paused_sandbox_provider({ cli: holdCliLabel(cli) }),
  sandbox_backend_unavailable: () => m.drain_paused_sandbox_backend(),
  sandbox_egress_unavailable: () => m.drain_paused_sandbox_egress(),
  target_repo_drain_off: (repo) => m.drain_paused_target_repo_drain_off({ repo }),
  machine_offline: (machine) => m.drain_paused_machine_offline({ machine }),
  machine_unfit: (machine) => m.drain_paused_machine_unfit({ machine }),
  no_suitable_machine: (needs) =>
    m.drain_paused_no_suitable_machine({ needs: holdNeedsLabel(needs) }),
  machine_stacked: (machine) => m.drain_paused_machine_stacked({ machine }),
};

/** Localized banner line for a paused drain, mapped from its reason + detail. */
export function pausedText(d: DrainStatus): string {
  const desig = d.detail ?? "";
  const gate = SPAWN_GATE_PAUSED[d.reason ?? ""];
  if (gate) return gate(desig);
  switch (d.reason) {
    case "claim_check_failed":
      return m.drain_claims_load_failed();
    case "orphaned_claims":
      return m.drain_claims_status();
    case "blocked":
      return m.drain_paused_blocked({ desig });
    case "changes_requested":
      return m.drain_paused_changes({ desig });
    case "error":
      return m.drain_paused_error({ desig });
    case "usage":
      return d.usageCeilingPct != null
        ? m.drain_paused_usage_ceiling({ pct: desig, ceiling: d.usageCeilingPct })
        : m.drain_paused_usage({ pct: desig });
    case "credits":
      return m.drain_paused_credits();
    // The host is short on memory: the next spawn waits its turn in the start queue.
    case "memory_pressure":
      return m.drain_paused_memory();
    // #1757: the epic's integration branch could not be ensured on the forge — detail carries the
    // branch. Without this case the generic "paused" copy would hide an actionable, nameable cause.
    case "epic_base_unavailable":
      return m.drain_paused_epic_base({ branch: desig });
    // #3101: the epic waits on its integration branch following the default branch.
    case "epic_base_stale":
      return m.drain_paused_epic_base_stale({ branch: desig });
    case "epic_base_conflict":
      return m.drain_paused_epic_base_conflict({ branch: desig });
    case "epic_predecessor_unlanded":
      return m.drain_paused_epic_predecessor({ epics: desig });
    // The forge's open-issue listing failed (e.g. a rate limit): the epic can't be assembled, so
    // nothing spawns or completes until it loads — name it instead of a generic pause.
    case "epic_unreadable":
      return m.drain_paused_epic_unreadable();
    // #4025: the epic's next child is claimed, but no session or PR holds the claim.
    case "epic_claim_orphaned":
      return m.drain_paused_epic_claim_orphaned({ num: desig });
    // #3105: the repo is still in project bootstrap — detail lists what is missing ("P2,P3,…").
    case "bootstrap_incomplete":
      return m.drain_paused_bootstrap({ missing: bootstrapMissingText(desig) });
    default:
      return m.drain_paused_generic();
  }
}
