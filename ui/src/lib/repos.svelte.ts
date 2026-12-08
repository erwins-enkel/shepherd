import type { IssueFilterRepoOverride, RepoEntry } from "./types";
import { listRepos } from "./api";

// Client cache of the repo index. Loaded on app start, and again when a checkout may have appeared
// since (a repo chip naming a project no known checkout has). Repos are keyed by NAME
// (the dir listRepos enumerates under repoRoot) — the map below resolves EITHER path
// form (raw `join(repoRoot, name)` or realpath, see RepoEntry.realPath) to that name,
// since session.repoPath is realpath-resolved while listRepos/backlog use the raw form.
class ReposStore {
  entries = $state<RepoEntry[]>([]);
  loaded = $state(false);
  error = $state<string | null>(null);

  // Overlapping loads land in start order: a response applies only when no later-started load has
  // applied yet, so an older scan can never undo what a newer one discovered.
  #started = 0;
  #applied = 0;

  /** `rescan`: the server re-probes repos whose forge lookup last missed (see `listRepos`). Once
   *  it resolves, `entries` is at least as new as this call's own request. */
  async load(opts: { rescan?: boolean } = {}) {
    const seq = ++this.#started;
    try {
      // Never let a shapeless body put a non-array here (#1800). `entries` feeds the
      // `pathIndex` $derived below, and a throw inside a $derived aborts the Svelte
      // flush batch it lands in — so one malformed bootstrap response silently drops
      // unrelated DOM and effects app-wide (the session detail never mounting on
      // mobile, a terminal pane never re-fitting) with only a boundary log to show
      // for it. Degrade to "no repos known" instead: every reader already handles it.
      const repos = (await listRepos(opts)).repos;
      if (seq <= this.#applied) return;
      this.#applied = seq;
      this.entries = Array.isArray(repos) ? repos : [];
      this.error = null;
    } catch (e) {
      if (seq > this.#applied) this.error = e instanceof Error ? e.message : "failed to load repos";
    } finally {
      this.loaded = true;
    }
  }

  /** path/realPath → name, so a caller holding either form resolves to the same entry. */
  pathIndex = $derived(
    new Map<string, string>(
      this.entries.flatMap((e) => [[e.path, e.name] as const, [e.realPath, e.name] as const]),
    ),
  );

  /** Resolved repo name for a path in either form, or null when unknown. */
  nameFor(repoPath: string): string | null {
    return this.pathIndex.get(repoPath) ?? null;
  }

  /** Forge slug (`owner/repo`) of the repo at a path in either form; null when the path is unknown
   *  or its remote isn't. */
  slugFor(repoPath: string): string | null {
    const name = this.nameFor(repoPath);
    if (name == null) return null;
    return this.entries.find((e) => e.name === name && e.remoteSlug)?.remoteSlug ?? null;
  }

  /** Whether the repo at a path (either form) is a fork — drives the default issue filter's
   *  fork rule (#3019). Unknown repo ⇒ false. */
  isFork(repoPath: string): boolean {
    const name = this.nameFor(repoPath);
    return name != null && this.entries.some((e) => e.name === name && e.isFork === true);
  }

  /** The default issue filter's override for the repo at a path (#3020). Overrides are keyed by
   *  realpath (like the server's repo_config), so either path form resolves; unknown repo ⇒ the
   *  key as given. */
  repoOverride(
    overrides: Record<string, IssueFilterRepoOverride> | undefined,
    repoPath: string,
  ): IssueFilterRepoOverride | undefined {
    if (!overrides) return undefined;
    const name = this.nameFor(repoPath);
    const entry = name == null ? undefined : this.entries.find((e) => e.name === name);
    return (entry && (overrides[entry.realPath] ?? overrides[entry.path])) ?? overrides[repoPath];
  }

  /** Sorted, unique repo names — the allowlist picker's candidate set. */
  knownNames = $derived([...new Set(this.entries.map((e) => e.name))].sort());
}

export const repos = new ReposStore();
