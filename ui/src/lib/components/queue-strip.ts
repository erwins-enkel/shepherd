import type { AgentProvider, AutoMergeStatus, DrainStatus, Session } from "../types";
import { m } from "#lib/paraglide/messages.js";
import { sortBlocked, type BlockState } from "../triage";
import { displayStatus } from "../display-status";
import { bootstrapMissingLabel } from "./readiness-greenfield-view";
import { providerLabel } from "#lib/reviewer-env.js";
import { basename } from "#lib/basename.js";
import {
  checkoutRepo,
  type ForgeRepo,
  type IdentityRepo,
  projectFilterKey,
  projectKeyRepo,
  type RepoResolve,
  repoResolver,
  sessionRepo,
} from "#lib/remote-sessions.js";
import { capabilityList } from "#lib/placement.js";

/** Enabled drains only, sorted by repo path — the per-repo drain lookup feeding repoChipRows. */
export function enabledDrains(drain: Record<string, DrainStatus>): DrainStatus[] {
  return Object.values(drain)
    .filter((d) => d.enabled)
    .sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** One chip in the horizontal repo-filter rail: one entry per repository with ≥1 live
 *  (non-archived) session, on this machine or another. */
export interface RepoChip {
  /** The repo-filter key: a checkout's path, or `project:…` (`projectFilterKey`) for a repository
   *  only other machines have checked out. The chip's menu and drain act on this checkout. */
  repoPath: string;
  /** Count of this repository's live (non-archived) sessions, on every machine and checkout. */
  count: number;
  /** How many of `count` are mirrored from other machines. */
  mirrored: number;
  /** The local checkout paths this chip covers — its live checkouts, plus its key when that is a
   *  path. Selecting the chip scopes the herd to all of them (`repoFilterScope`). */
  paths: string[];
  /** The repository, as the view resolves it; null for a checkout without a project. */
  repo: ForgeRepo | null;
  /** Display name: the folder name, or — when two chips would read the same — `owner/repo`, or
   *  `host/owner/repo` when that collides too. */
  label: string;
  /** Emoji lookup keys, in order: the key, then for a host-qualified project chip its key from
   *  before hosts (`project:<slug>`) when that resolves to this chip. */
  iconKeys: string[];
  /** Enabled drain for this repo, or null. */
  drain: DrainStatus | null;
}

/** One repository's live sessions while the rail is assembled. */
interface ChipGroup {
  repo: ForgeRepo | null;
  paths: Set<string>;
  count: number;
  mirrored: number;
}

/**
 * One chip per repository that currently has ≥1 live session (any status EXCEPT "archived").
 * Sourced from the unfiltered herd `sessions` so the repo filter can scope to idle/blocked/done
 * repos too. Enriched with the repo's enabled drain. Sorted by repoPath.
 *
 * A repository is its forge identity — `owner/repo` and host (`resolve`d for display, the same
 * resolver the filter uses, so a chip, its count and its selection agree). Every local checkout
 * of it and every session mirrored from a connected machine (`remote`, #2762) counts on one chip,
 * keyed by its first live checkout's path; while only other machines run it, by its first checkout
 * here by realpath; with no checkout here, by `projectFilterKey`. A local session in a checkout
 * without a project has a chip of its own path; a mirrored session without a project gets none.
 */
export function repoChipRows(
  sessions: readonly Session[],
  drain: Record<string, DrainStatus>,
  remote: readonly Session[] = [],
  repos: readonly IdentityRepo[] = [],
  resolve: RepoResolve = repoResolver(repos, remote),
): RepoChip[] {
  const groups = new Map<string, ChipGroup>();
  const groupOf = (id: string, repo: ForgeRepo | null): ChipGroup => {
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { repo, paths: new Set(), count: 0, mirrored: 0 }));
    return group;
  };
  for (const s of sessions) {
    if (s.status === "archived") continue;
    const entry = repos.find((r) => r.path === s.repoPath || r.realPath === s.repoPath);
    const own = entry ? checkoutRepo(entry) : null;
    const repo = own ? resolve(own) : null;
    const group = groupOf(repo ? projectFilterKey(repo) : `path:${s.repoPath}`, repo);
    group.paths.add(s.repoPath);
    group.count += 1;
  }
  for (const s of remote) {
    const own = s.status === "archived" ? null : sessionRepo(s);
    if (!own) continue;
    const repo = resolve(own);
    const group = groupOf(projectFilterKey(repo), repo);
    group.count += 1;
    group.mirrored += 1;
  }
  if (groups.size === 0) return [];

  const drains = new Map(enabledDrains(drain).map((d) => [d.repoPath, d]));
  const rows = [...groups.values()].map((group) => {
    const live = [...group.paths].sort();
    const repo = group.repo;
    const key = live[0] ?? firstCheckout(repo!, repos, resolve) ?? projectFilterKey(repo!);
    const paths = projectKeyRepo(key) === null && !live.includes(key) ? [...live, key] : live;
    return {
      repoPath: key,
      count: group.count,
      mirrored: group.mirrored,
      paths,
      repo,
      label: "",
      iconKeys: iconKeysOf(key, repo, resolve),
      drain: drains.get(key) ?? null,
    };
  });
  const labels = chipLabels(rows);
  return rows
    .map((row, i) => ({ ...row, label: labels[i]! }))
    .sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** The realpath of this machine's first checkout of `repo` (by realpath), or null. */
function firstCheckout(
  repo: ForgeRepo,
  repos: readonly IdentityRepo[],
  resolve: RepoResolve,
): string | null {
  const want = projectFilterKey(repo);
  const paths = repos
    .filter((r) => {
      const own = checkoutRepo(r);
      return !!own && projectFilterKey(resolve(own)) === want;
    })
    .map((r) => r.realPath)
    .sort();
  return paths[0] ?? null;
}

/** A chip's emoji keys: its own, then — for a host-qualified project chip — its key from before
 *  hosts, but only when that resolves to this very repository (never while two hosts share it). */
function iconKeysOf(key: string, repo: ForgeRepo | null, resolve: RepoResolve): string[] {
  if (!repo?.host || projectKeyRepo(key) === null) return [key];
  const legacy = { host: null, slug: repo.slug };
  return projectFilterKey(resolve(legacy)) === key ? [key, projectFilterKey(legacy)] : [key];
}

/** Each chip's label: its folder name (the key's basename), unless another chip's reads the same
 *  (ignoring case) — then `owner/repo`, or `host/owner/repo` where that collides too. A chip without
 *  a project keeps its folder name. */
function chipLabels(rows: readonly { repoPath: string; repo: ForgeRepo | null }[]): string[] {
  const collide = (names: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const n of names) counts.set(n.toLowerCase(), (counts.get(n.toLowerCase()) ?? 0) + 1);
    return (name: string) => (counts.get(name.toLowerCase()) ?? 0) > 1;
  };
  const bases = rows.map((row) => basename(row.repoPath));
  const baseCollides = collide(bases);
  const owned = rows.map((row, i) =>
    baseCollides(bases[i]!) && row.repo ? row.repo.slug : bases[i]!,
  );
  const ownedCollides = collide(owned.filter((_, i) => baseCollides(bases[i]!) && rows[i]!.repo));
  return rows.map((row, i) => {
    if (!baseCollides(bases[i]!) || !row.repo) return bases[i]!;
    return ownedCollides(owned[i]!) && row.repo.host
      ? `${row.repo.host}/${row.repo.slug}`
      : owned[i]!;
  });
}

/** Whether a chip combines sessions from more than one place: this machine and another, or more
 *  than one checkout here. */
function chipCombined(chip: RepoChip): boolean {
  return chip.paths.length > 1 || (chip.mirrored > 0 && chip.mirrored < chip.count);
}

/** The key of the chip that covers `path` (its key or one of its checkouts), else `path` itself —
 *  so a click from a session in a chip's second checkout toggles that chip. */
export function repoChipKeyOf(path: string, chips: readonly RepoChip[]): string {
  return chips.find((c) => c.repoPath === path || c.paths.includes(path))?.repoPath ?? path;
}

/** The herd's repo scope: the selected keys plus every checkout path the selected chips cover, so
 *  a chip spanning two checkouts shows the sessions of both. Empty when nothing is selected. */
export function repoFilterScope(
  repoFilter: ReadonlySet<string>,
  chips: readonly RepoChip[],
): ReadonlySet<string> {
  if (repoFilter.size === 0) return EMPTY_REPO_FILTER;
  const covered = chips.filter((c) => repoFilter.has(c.repoPath)).flatMap((c) => c.paths);
  return new Set([...repoFilter, ...covered]);
}

/**
 * The chip that now stands for `key`, a key no chip has any more: the chip whose checkouts include
 * it (its repository re-keyed after its first checkout went idle), else the chip of the same
 * repository — a project checked out here since, or a pin saved before hosts (`project:<slug>`)
 * whose host is now known. Null while `key` is itself a chip, or when nothing stands for it.
 */
export function successorChipKey(
  key: string,
  chips: readonly RepoChip[],
  repos: readonly IdentityRepo[],
  resolve: RepoResolve,
): string | null {
  if (chips.some((c) => c.repoPath === key)) return null;
  const holder = chips.find((c) => c.paths.includes(key));
  if (holder) return holder.repoPath;
  const entry = repos.find((r) => r.path === key || r.realPath === key);
  const own = projectKeyRepo(key) ?? (entry ? checkoutRepo(entry) : null);
  if (!own) return null;
  const want = projectFilterKey(resolve(own));
  return chips.find((c) => c.repo && projectFilterKey(c.repo) === want)?.repoPath ?? null;
}

/**
 * Chip keys the repo list cannot place — a project key (no checkout of it known here) or a path no
 * entry names. Either may mean a checkout appeared since the list was read.
 */
export function unplacedChipKeys(
  chips: readonly RepoChip[],
  repos: readonly IdentityRepo[],
): string[] {
  const known = new Set(repos.flatMap((r) => [r.path, r.realPath]));
  return chips
    .map((c) => c.repoPath)
    .filter((key) => projectKeyRepo(key) !== null || !known.has(key));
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

/** The chip rail renders when ≥2 repos have a live session (real filtering need), when the one
 *  repo's chip combines sessions from several places (`chipCombined` — its count says they are one
 *  repository), OR when a still-live selected repo remains — so a filter stays visible and can be
 *  toggled off, even after all other repos leave the herd. */
export function chipRailVisible(chips: RepoChip[], repoFilter: ReadonlySet<string>): boolean {
  return (
    chips.length >= 2 ||
    (chips.length === 1 && chipCombined(chips[0]!)) ||
    (repoFilter.size > 0 && chips.some((c) => repoFilter.has(c.repoPath)))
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
 * active (running) session, else the first session in the repo. The repo is the chip's local
 * checkouts (`repoPaths`, its `repoFilterScope`). A repo only other machines still run picks
 * among its mirrored sessions (`mirrored.sessions`, the caller's `inRepoFilter` of this repo) the
 * same way, by their last update. Returns null when nothing should change — the user is already on
 * a session in this repo (local, or the mirrored `mirrored.selectedId`), the repo has no session,
 * or the best target is already selected.
 */
export function pickRepoSwitchTarget(
  repoPaths: ReadonlySet<string>,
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
  if (selected && repoPaths.has(selected.repoPath)) return null;
  if (mirrored.sessions.some((s) => s.id === mirrored.selectedId)) return null;
  const inRepo = sessions.filter((s) => repoPaths.has(s.repoPath));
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
    state === "migrations" ||
    state === "protected_paths" ||
    state === "manual_steps"
  );
}

/**
 * Localized label for a merge-train state code.
 * Returns an empty string for null/undefined (idle) — callers should guard before rendering.
 * A code this client does not know reads as itself, so a row never renders without a reason.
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
    case "protected_paths":
      return m.automerge_state_protected_paths();
    case "manual_steps":
      return m.automerge_state_manual_steps();
    default:
      return state ?? "";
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
