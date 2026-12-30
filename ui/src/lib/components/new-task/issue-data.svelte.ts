import { listIssues } from "#lib/api.js";
import type { Issue, IssueFetchAttempt } from "#lib/types.js";
import { viewerCache } from "#lib/viewer-cache.svelte.js";

/**
 * Single issue-data owner for the New Task modal: PromptSources' panel and the inline
 * `#` IssueSearchMenu render from ONE instance, so a repo selection issues exactly one
 * listIssues call shared by both (one fetch per selection generation).
 *
 * Generation-safe: every load() bumps a monotonic generation and a resolution applies
 * only when its captured generation is still current — this subsumes a path comparison
 * and closes the A→B→A clobber (an old A response arriving after the return to A).
 *
 * Failure semantics mirror PromptSources' previous inline load: local state resets
 * (loadError distinguishable from a genuine zero-open-issues success via `slug`), but
 * the viewerCache entry is deliberately NOT evicted — it is session-lived last-known-good
 * so a transient reload failure never silently disables the assigned-others notice.
 */
export class IssueData {
  issues = $state<Issue[]>([]);
  slug = $state<string | null>(null);
  viewer = $state<string | null>(null);
  loading = $state(false);
  /** True when the fetch failed OR a partial success carried an error alongside issues. */
  loadError = $state(false);
  /** True when the repo runs in lightweight (local-only) mode — the empty issues[]
   *  and null slug are deliberate, so the UI names the mode instead of blaming a
   *  missing GitHub upstream. False whenever the fetch didn't settle cleanly. */
  lightweight = $state(false);
  /** True for a repo on Entire (#4758) — it has no issues Shepherd reads, by design. */
  entire = $state(false);
  /** The gh transports that ran and failed, in the order they ran (GitHub repos only).
   *  Empty when the server sent none — including when the request itself failed, where
   *  the server never got to say anything. */
  attempts = $state<IssueFetchAttempt[]>([]);

  #generation = 0;

  load(repoPath: string): void {
    const gen = ++this.#generation;
    this.issues = [];
    this.slug = null;
    this.viewer = null;
    this.loadError = false;
    this.lightweight = false;
    this.entire = false;
    this.attempts = [];
    if (!repoPath) {
      this.loading = false;
      return;
    }
    this.loading = true;
    listIssues(repoPath)
      .then((r) => {
        if (gen !== this.#generation) return;
        this.slug = r.slug;
        this.issues = r.issues;
        this.viewer = r.viewer;
        viewerCache.set(repoPath, r.viewer);
        this.loadError = r.error != null;
        this.lightweight = r.lightweight === true;
        this.entire = r.forgeKind === "entire";
        this.attempts = r.attempts ?? [];
        this.loading = false;
      })
      .catch(() => {
        if (gen !== this.#generation) return;
        this.slug = null;
        this.issues = [];
        this.viewer = null;
        this.loadError = true;
        this.lightweight = false;
        this.entire = false;
        this.attempts = [];
        this.loading = false;
      });
  }
}
