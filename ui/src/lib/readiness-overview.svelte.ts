import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { fileReadinessIssues, getReadinessIssues, getReadinessOverview } from "#lib/api.js";
import {
  issuesByPath,
  operatorOnlyIds,
  rowState,
  scoredRepos,
  shownRepos,
  type CheckPick,
  type RepoGroup,
  type RowResult,
  type RowState,
} from "#lib/components/readiness-overview-view.js";
import type {
  ReadinessFileResult,
  ReadinessIssue,
  ReadinessOverview,
  RepoReadinessIssues,
  ScoredRepo,
} from "#lib/types.js";

/** The Readiness overview's data and view state. Owned by BacklogView, so opening a repo and coming
 *  back finds the same filter, search and picked check. */
export class ReadinessOverviewState {
  // Large responses that are only ever reassigned → raw, no deep proxy.
  overview = $state.raw<ReadinessOverview | null>(null);
  loading = $state(false);
  loadError = $state(false);

  /** null until read. */
  issues = $state.raw<RepoReadinessIssues[] | null>(null);
  issuesError = $state(false);

  group = $state<RepoGroup>("behind");
  pick = $state.raw<CheckPick | null>(null);
  query = $state("");
  showSmaller = $state(false);
  /** Phone: which of its two lists is up. */
  phoneList = $state<"repos" | "checks">("repos");
  readonly selected = new SvelteSet<string>();

  /** Repos with a filing request in flight, whatever the mode. */
  readonly filing = new SvelteSet<string>();
  readonly #results = new SvelteMap<string, RowResult>();
  #issuesLoading = false;
  /** Issues filed or found while the open-issue read ran; its answer may predate them. */
  #foundMeanwhile: { path: string; issues: ReadinessIssue[] }[] = [];
  // Bumped per scan: an answer to an older one is dropped.
  #scan = 0;

  readonly scored = $derived(this.overview ? scoredRepos(this.overview) : []);
  readonly shown = $derived(
    shownRepos(this.scored, { group: this.group, pick: this.pick, query: this.query }),
  );
  readonly #operatorOnly = $derived(operatorOnlyIds(this.overview?.checks ?? []));
  readonly #issuesByPath = $derived(issuesByPath(this.issues ?? []));
  readonly fileable = $derived(this.shown.filter((r) => this.row(r).kind === "ready"));
  /** Selected rows that are on screen and can still be filed. */
  readonly picked = $derived(this.fileable.filter((r) => this.selected.has(r.path)));

  #key(path: string): string {
    return `${this.pick?.id ?? "all"}:${path}`;
  }

  row(r: ScoredRepo): RowState {
    return rowState(r, {
      pick: this.pick,
      operatorOnly: this.#operatorOnly,
      issues: this.#issuesByPath.get(r.path) ?? [],
      filing: this.filing.has(r.path),
      result: this.#results.get(this.#key(r.path)),
    });
  }

  /** First load; no-op once it started or answered. */
  async ensure(): Promise<void> {
    if (!this.overview && !this.loading && !this.loadError) await this.#load();
  }

  async ensureIssues(): Promise<void> {
    if (this.issues === null && !this.issuesError && !this.#issuesLoading)
      await this.#loadIssues(this.#scan);
  }

  /** "Scan again" / retry: fresh scores and a fresh look at the open issues. */
  async rescan(): Promise<void> {
    this.#results.clear();
    this.selected.clear();
    const load = this.#load();
    await Promise.all([load, this.#loadIssues(this.#scan)]);
  }

  async #load(): Promise<void> {
    const scan = ++this.#scan;
    this.loading = true;
    this.loadError = false;
    try {
      const overview = await getReadinessOverview();
      if (scan === this.#scan) this.overview = overview;
    } catch {
      if (scan !== this.#scan) return;
      // Stale scores must not pass for the scan that just failed.
      this.overview = null;
      this.loadError = true;
    } finally {
      if (scan === this.#scan) this.loading = false;
    }
  }

  async #loadIssues(scan: number): Promise<void> {
    this.issuesError = false;
    this.#issuesLoading = true;
    this.#foundMeanwhile = [];
    try {
      const { repos } = await getReadinessIssues();
      if (scan !== this.#scan) return;
      this.issues = repos;
      for (const { path, issues } of this.#foundMeanwhile) this.#mergeIssues(path, issues);
    } catch {
      if (scan === this.#scan) this.issuesError = true;
    } finally {
      if (scan === this.#scan) this.#issuesLoading = false;
    }
  }

  setGroup(group: RepoGroup): void {
    this.group = group;
    this.selected.clear();
  }

  setPick(pick: CheckPick | null): void {
    this.pick = pick;
    this.selected.clear();
  }

  toggle(path: string): void {
    if (!this.selected.delete(path)) this.selected.add(path);
  }

  toggleAll(): void {
    const all = this.picked.length === this.fileable.length;
    this.selected.clear();
    if (!all) for (const r of this.fileable) this.selected.add(r.path);
  }

  /** File for `paths` in the current mode. */
  async file(paths: string[]): Promise<void> {
    const todo = paths.filter((p) => !this.filing.has(p));
    if (!todo.length) return;
    const check = this.pick?.id ?? null;
    const keys = todo.map((path) => ({ path, key: this.#key(path) }));
    for (const p of todo) {
      this.filing.add(p);
      this.selected.delete(p);
    }
    try {
      const { results } = await fileReadinessIssues(todo, check);
      for (const { path, key } of keys)
        this.#settle(
          path,
          key,
          results.find((r) => r.path === path),
        );
    } catch {
      // Some issues may exist by now; a retry is safe, the server looks for them first.
      for (const { key } of keys)
        this.#results.set(key, { kind: "failed", reason: "request_failed" });
    } finally {
      for (const p of todo) this.filing.delete(p);
    }
  }

  #settle(path: string, key: string, r: ReadinessFileResult | undefined): void {
    if (r?.status === "filed") {
      this.#addIssues(path, [r.issue]);
      this.#results.set(key, { kind: "filed", issue: r.issue, labelled: r.labelled });
    } else if (r?.status === "already_open") {
      this.#addIssues(path, r.issues);
      this.#results.delete(key);
    } else if (r?.status === "nothing_to_file") {
      this.#results.set(key, { kind: "nothing" });
    } else {
      const reason = r?.status === "failed" ? r.reason : "create_failed";
      this.#results.set(key, { kind: "failed", reason });
    }
  }

  #addIssues(path: string, issues: ReadinessIssue[]): void {
    if (this.#issuesLoading) this.#foundMeanwhile.push({ path, issues });
    this.#mergeIssues(path, issues);
  }

  #mergeIssues(path: string, found: ReadinessIssue[]): void {
    const rows = this.issues ?? [];
    const row = rows.find((r) => r.path === path) ?? {
      path,
      state: "unknown" as const,
      issues: [],
    };
    const added = found.filter((i) => !row.issues.some((known) => known.number === i.number));
    const issues = [...row.issues, ...added];
    this.issues = [...rows.filter((r) => r.path !== path), { ...row, issues }];
  }
}
