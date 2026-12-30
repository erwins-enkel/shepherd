<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { on } from "svelte/events";
  import type { BacklogProject, DrainStatus } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { repoConfig } from "#lib/reviews.svelte.js";
  import { relativeTimeAgo } from "#lib/format.js";
  import { getLocale } from "#lib/i18n.js";
  import { clock } from "#lib/now.svelte.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import { coldRepoExplanation } from "#lib/tooltips/explanations.js";
  import AddRepoButton from "./AddRepoButton.svelte";
  import RepoMark from "./RepoMark.svelte";
  import { configFetchText, pausedText } from "./queue-strip";
  import {
    filterProjects,
    groupRepos,
    nearestInDirection,
    repoOwnerName,
    repoRunState,
    sizeShare,
    sortProjects,
    type RepoSort,
  } from "./backlog-view";

  // The desktop Repos dialog's entry when no single repo is preselected (no dashboard
  // filter, or several repos filtered): a full-width grid instead of list + reading view.
  // "Pinned" and "Recently edited" get large tiles (counts + what the drain is doing), "All repos"
  // compact ones with a size bar. Search and sort are local — independent of the header
  // switcher's popover scope. The parent (BacklogView) owns the repo selection.
  let {
    projects,
    drain = undefined,
    filteredCount = 0,
    onselect,
    onaddclone,
    onaddfork,
    onaddnewproject,
  }: {
    /** Already scoped by the parent (visible repos, narrowed to the dashboard filter). */
    projects: BacklogProject[];
    /** Live drain status keyed by repo path — the tiles' "what is it doing" line. */
    drain?: Record<string, DrainStatus>;
    /** How many repos the dashboard filter narrowed the grid to; 0 → not narrowed. */
    filteredCount?: number;
    onselect: (path: string) => void;
    onaddclone: () => void;
    onaddfork: () => void;
    onaddnewproject: () => void;
  } = $props();

  let query = $state("");
  let sort = $state<RepoSort>("issues");
  let root = $state<HTMLElement>();
  let searchEl = $state<HTMLInputElement>();

  // #3305: repos whose PRs auto-merge holds for lack of PR CI — flagged on the tile, and the
  // bar's toggle narrows the grid to them.
  let onlyHeld = $state(false);
  const held = (p: BacklogProject) => repoConfig.noPrCiHeld(p.path, p.noPrCiHold ?? false);
  const heldCount = $derived(projects.filter(held).length);

  const searching = $derived(query.trim() !== "");
  const filtered = $derived(
    filterProjects(projects, { hasIssues: false, hasPRs: false, query }).filter(
      (p) => !onlyHeld || held(p),
    ),
  );
  // Same grouping as the switcher (pinned → recents → rest); a search flattens the list.
  // The parent already dropped hidden repos, so `grouped.hidden` stays empty here.
  const grouped = $derived(
    groupRepos(filtered, {
      pinned: repoConfig.pinned,
      hidden: repoConfig.hidden,
      recent: !searching,
    }),
  );
  // A search keeps filterProjects' relevance order; the sort applies to the browse list.
  const rest = $derived(searching ? grouped.rest : sortProjects(grouped.rest, sort));
  const maxIssues = $derived(Math.max(0, ...projects.map((p) => p.openIssues ?? 0)));

  // The search takes the cursor — "just type" — but only inside the dialog: the inline
  // empty-herd panel must not steal focus, or the page's single-key shortcuts go quiet.
  $effect(() => {
    if (searchEl?.closest('[role="dialog"]')) searchEl.focus({ preventScroll: true });
  });

  // #2837: a cold repo gets no background reads; its counts are last-known as of `countsAt`.
  // An older server omits `warm` — treat that as warm.
  const cold = (p: BacklogProject) => p.warm === false;
  const asOf = (p: BacklogProject) =>
    cold(p) && p.countsAt != null
      ? m.repos_grid_as_of({ ago: relativeTimeAgo(p.countsAt, clock.current, getLocale()) })
      : null;

  const prCount = (p: BacklogProject) => p.prKinds?.regular ?? p.openPRs ?? "—";

  function counts(p: BacklogProject): string {
    const issues = p.openIssues ?? "—";
    const prs = prCount(p);
    return p.workflows === null
      ? m.repos_switcher_tile_counts({ issues, prs })
      : m.repos_grid_counts_actions({ issues, prs, actions: p.workflows });
  }

  /** The drain's line, with a failing rules fetch (#4303) appended — never hidden behind it. */
  function runLine(p: BacklogProject): { text: string; paused: boolean } | null {
    const d = drain?.[p.path];
    if (!d) return null;
    const line = drainLine(d);
    const fetch = configFetchText(d);
    if (!fetch) return line;
    return line?.text
      ? { text: `${line.text} · ${fetch}`, paused: line.paused }
      : { text: fetch, paused: false };
  }

  function drainLine(d: DrainStatus): { text: string; paused: boolean } | null {
    const s = repoRunState(d);
    if (s?.kind === "paused") return { text: pausedText(d), paused: true };
    if (d?.claimDiagnosticsFailed) return { text: m.drain_claims_load_failed(), paused: false };
    if (d?.claimDiagnostics?.length) return { text: m.drain_claims_status(), paused: false };
    if (!s) return null;
    const agents = s.inFlight > 0 ? m.drain_inflight({ count: s.inFlight, max: s.max }) : null;
    const lead = s.kind === "epic" ? m.repooverview_leading_only({ epic: s.epic }) : null;
    return { text: [lead, agents].filter((t) => t !== null).join(" · "), paused: false };
  }

  // Roving DOM focus over the tiles in document order. The search keeps the cursor while
  // typing; ↓ steps into the grid, ↵ opens the top match, ↑ from the first row returns to
  // the search. Native listener (svelte/events `on`), not onkeydown={…}: Svelte delegates
  // `keydown` to the app root, which runs after the dialog card's own Escape listener —
  // the card would close the whole dialog before a clear-the-search Escape was seen.
  function tiles(): HTMLElement[] {
    return root ? Array.from(root.querySelectorAll<HTMLElement>(".rg-tile")) : [];
  }

  function onSearchKey(e: KeyboardEvent) {
    const list = tiles();
    if (e.key === "Escape" && query !== "") {
      e.preventDefault();
      query = "";
    } else if (e.key === "ArrowDown" && list.length > 0) {
      e.preventDefault();
      list[0].focus();
    } else if (e.key === "Enter" && list.length > 0) {
      e.preventDefault();
      list[0].click();
    }
  }

  function onTileKey(e: KeyboardEvent, list: HTMLElement[], at: number) {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      list[Math.max(0, Math.min(list.length - 1, at + (e.key === "ArrowRight" ? 1 : -1)))].focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const down = e.key === "ArrowDown";
      const next = nearestInDirection(
        list.map((el) => el.getBoundingClientRect()),
        at,
        down ? 1 : -1,
      );
      if (next !== null) list[next].focus();
      else if (!down) searchEl?.focus();
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    if (target === searchEl) {
      onSearchKey(e);
      return;
    }
    const list = tiles();
    const at = target instanceof HTMLElement ? list.indexOf(target) : -1;
    if (at >= 0) onTileKey(e, list, at);
  }

  $effect(() => {
    const el = root;
    if (el) return on(el, "keydown", onKeydown);
  });
</script>

<!-- The tip neither pins nor swallows the click: a click on the pill still opens the repo. -->
{#snippet coldPill()}
  <span
    class="rg-cold"
    {@attach fromAction(statusTip, () => ({
      text: coldRepoExplanation(),
      stopClickPropagation: false,
      pinOnClick: false,
    }))}
  >
    {m.repos_grid_cold()}
  </span>
{/snippet}

<!-- Cold leads the age line, not the title row: in the title it squeezed the repo name out. -->
{#snippet entireLine()}
  <span class="rg-asof" title={m.projectrow_entire_experimental_title()}>
    {m.projectrow_entire_experimental()}
  </span>
{/snippet}

{#snippet coldLine(project: BacklogProject)}
  {const age = $derived(asOf(project))}
  <span class="rg-cold-line">
    {@render coldPill()}
    {#if age}<span class="rg-asof">{age}</span>{/if}
  </span>
{/snippet}

{#snippet bigTile(project: BacklogProject)}
  {const id = $derived(repoOwnerName(project))}
  {const run = $derived(runLine(project))}
  <button class="rg-tile rg-tile-big" type="button" onclick={() => onselect(project.path)}>
    <span class="rg-title">
      <RepoMark path={project.path} name={id.name} favicon={project.faviconUrl} />
      <span class="rg-name">{id.name}</span>
    </span>
    {#if id.owner}<span class="rg-owner">{id.owner}</span>{/if}
    <span class="rg-counts">{counts(project)}</span>
    {#if project.kind === "entire"}{@render entireLine()}{/if}
    {#if cold(project)}{@render coldLine(project)}{/if}
    {#if run}
      <span class={["rg-run", { paused: run.paused }]}>
        <span aria-hidden="true">●</span>
        {run.text}
      </span>
    {/if}
    {#if held(project)}
      <span class="rg-hold"><span aria-hidden="true">⚠</span> {m.repos_grid_no_pr_ci()}</span>
    {/if}
  </button>
{/snippet}

<section class="rg" bind:this={root} aria-label={m.repos_switcher_choose()}>
  <div class="rg-bar">
    <div class="rg-search-wrap">
      <span class="rg-search-icon" aria-hidden="true">⌕</span>
      <input
        bind:this={searchEl}
        bind:value={query}
        class="rg-search"
        type="text"
        autocomplete="off"
        spellcheck={false}
        placeholder={m.repos_grid_search()}
        aria-label={m.repos_grid_search()}
      />
      {#if searching}
        <button
          class="rg-search-clear"
          type="button"
          aria-label={m.backlog_filter_search_clear()}
          onclick={() => {
            query = "";
            searchEl?.focus();
          }}
        >
          ×
        </button>
      {/if}
    </div>
    <select class="rg-sort" bind:value={sort} aria-label={m.repos_grid_sort_aria()}>
      <option value="issues">{m.repos_grid_sort_issues()}</option>
      <option value="name">{m.repos_grid_sort_name()}</option>
    </select>
    {#if filteredCount > 0}
      <span class="rg-badge">{m.repos_grid_filtered({ count: filteredCount })}</span>
    {/if}
    {#if heldCount > 0 || onlyHeld}
      <button
        type="button"
        class="rg-hold-filter"
        aria-pressed={onlyHeld}
        onclick={() => (onlyHeld = !onlyHeld)}
      >
        <span aria-hidden="true">⚠</span>
        {m.repos_grid_no_pr_ci_filter({ count: heldCount })}
      </button>
    {/if}
    <span class="rg-add">
      <AddRepoButton onclone={onaddclone} onfork={onaddfork} onnewproject={onaddnewproject} />
    </span>
  </div>

  <div class="rg-scroll">
    {#if filtered.length === 0}
      <div class="rg-empty">{m.backlog_filter_none_match()}</div>
    {/if}

    {#if grouped.pinned.length > 0}
      <div class="rg-label">{m.backlog_pinned_heading()}</div>
      <div class="rg-big">
        {#each grouped.pinned as project (project.path)}
          {@render bigTile(project)}
        {/each}
      </div>
    {/if}

    {#if grouped.recents.length > 0}
      <div class="rg-label">{m.repos_grid_recent()}</div>
      <div class="rg-big">
        {#each grouped.recents as project (project.path)}
          {@render bigTile(project)}
        {/each}
      </div>
    {/if}

    {#if rest.length > 0}
      <div class="rg-label">{m.repos_switcher_all()}</div>
      <div class="rg-small">
        {#each rest as project (project.path)}
          {const name = $derived(repoOwnerName(project).name)}
          {const smallCounts = $derived(
            m.repos_switcher_tile_counts({
              issues: project.openIssues ?? "—",
              prs: prCount(project),
            }),
          )}
          <button
            class="rg-tile rg-tile-small"
            type="button"
            onclick={() => onselect(project.path)}
          >
            <span class="rg-small-row">
              <span class="rg-title">
                <RepoMark path={project.path} {name} favicon={project.faviconUrl} />
                <span class="rg-name" style:--rg-name-ch={Math.min(name.length, 7)}>{name}</span>
              </span>
              <span class="rg-small-counts">
                <span class="rg-small-counts-text" title={smallCounts}>{smallCounts}</span>
                {#if held(project)}
                  <span class="rg-hold-mark" role="img" aria-label={m.repos_grid_no_pr_ci()}>
                    ⚠
                  </span>
                {/if}
              </span>
            </span>
            {#if project.kind === "entire"}{@render entireLine()}{/if}
            {#if cold(project)}{@render coldLine(project)}{/if}
            <span class="rg-size" aria-hidden="true">
              <span
                class="rg-size-fill"
                style:width="{sizeShare(project.openIssues, maxIssues) * 100}%"
              ></span>
            </span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <div class="rg-foot">
    <span class="rg-hint" aria-hidden="true">{m.repos_switcher_hint()}</span>
  </div>
</section>

<style>
  .rg {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    color: var(--color-ink);
  }

  .rg-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--color-line);
    flex-shrink: 0;
  }

  .rg-search-wrap {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
  }
  .rg-search {
    width: 100%;
    min-height: 40px;
    padding: 0 32px 0 32px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    letter-spacing: 0.03em;
    outline: none;
    transition: border-color 0.12s;
  }
  .rg-search::placeholder {
    color: var(--color-muted);
  }
  .rg-search:focus {
    border-color: var(--color-ink);
  }
  .rg-search-icon {
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--color-muted);
    font-size: var(--fs-base);
    pointer-events: none;
  }
  .rg-search-clear {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    min-height: 36px;
    padding: 0 8px;
    background: transparent;
    border: none;
    color: var(--color-muted);
    font-size: var(--fs-base);
    line-height: 1;
    cursor: pointer;
    touch-action: manipulation;
  }
  .rg-search-clear:hover {
    color: var(--color-ink);
  }

  .rg-sort {
    flex-shrink: 0;
    min-height: 40px;
    padding: 0 8px;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    cursor: pointer;
  }
  .rg-sort:hover {
    border-color: var(--color-line-bright);
  }
  .rg-sort:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 2px;
  }

  .rg-badge {
    flex-shrink: 0;
    padding: 2px 8px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  .rg-add {
    flex-shrink: 0;
    display: inline-flex;
  }

  .rg-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 16px 16px;
  }

  .rg-label {
    padding: 14px 2px 6px;
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-muted);
  }

  .rg-big {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 8px;
  }
  .rg-small {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 6px;
  }

  .rg-tile {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    touch-action: manipulation;
    transition:
      border-color 0.12s,
      background 0.12s;
  }
  .rg-tile:hover {
    border-color: var(--color-line-bright);
    background: var(--color-hover);
  }
  .rg-tile:focus-visible {
    outline: 1px solid var(--color-line-bright);
    outline-offset: -1px;
    border-color: var(--color-line-bright);
    background: var(--color-sel);
  }

  .rg-title {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .rg-name {
    min-width: 0;
    color: var(--color-ink-bright);
    font-family: var(--font-mono);
    font-size: var(--fs-base);
    font-weight: 500;
    letter-spacing: 0.03em;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .rg-owner {
    color: var(--color-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .rg-counts {
    color: var(--color-ink);
    font-size: var(--fs-meta);
    font-variant-numeric: tabular-nums;
  }
  /* Badge recipe (/design-system): read-only, neutral — cold is quiet context, not an alarm. */
  .rg-cold {
    flex-shrink: 0;
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
  }
  .rg-cold-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .rg-asof {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
  }
  .rg-run {
    display: flex;
    align-items: baseline;
    gap: 6px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
  }
  .rg-run > span:first-child {
    color: var(--status-running);
  }
  .rg-run.paused,
  .rg-run.paused > span:first-child {
    color: var(--status-blocked);
  }

  .rg-hold {
    color: var(--status-warn);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
  }
  .rg-hold-mark {
    flex-shrink: 0;
    margin-left: 6px;
    color: var(--status-warn);
  }
  .rg-hold-filter {
    flex-shrink: 0;
    min-height: 40px;
    padding: 0 10px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    cursor: pointer;
  }
  .rg-hold-filter > span {
    color: var(--status-warn);
  }
  .rg-hold-filter:hover {
    border-color: var(--color-line-bright);
  }
  .rg-hold-filter[aria-pressed="true"] {
    border-color: var(--color-amber);
    background: var(--color-sel);
    color: var(--color-ink-bright);
  }
  .rg-hold-filter:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 2px;
  }

  .rg-tile-small {
    gap: 6px;
    padding: 8px 10px;
  }
  .rg-small-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
  }
  /* The name gives way first; the counts clip only once it is down to its own width or
     6 chars + ellipsis (--rg-name-ch = min(length, 7)), whichever is less. Basis 0 hands the title
     all the slack; inline-size containment makes the name's minimum that guard instead of its
     full text. Past the guard the counts text ellipsizes; the ⚠ stays. */
  .rg-small-row > .rg-title {
    flex: 1 1 0;
    min-width: auto;
  }
  .rg-small-row .rg-name {
    flex: 1 1 auto;
    contain: inline-size;
    min-width: calc(var(--rg-name-ch) * (1ch + 0.03em));
  }
  .rg-small-counts {
    display: flex;
    align-items: center;
    flex: 0 1 auto;
    min-width: 0;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    font-variant-numeric: tabular-nums;
  }
  .rg-small-counts-text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .rg-size {
    display: block;
    height: 2px;
    background: var(--color-line);
  }
  .rg-size-fill {
    display: block;
    height: 100%;
    background: var(--color-line-bright);
  }

  .rg-empty {
    padding: 28px 8px;
    text-align: center;
    font-size: var(--fs-micro);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--color-faint);
  }

  .rg-foot {
    display: flex;
    justify-content: flex-end;
    padding: 6px 16px;
    border-top: 1px solid var(--color-line);
    flex-shrink: 0;
  }
  .rg-hint {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  @media (pointer: coarse) {
    .rg-tile {
      min-height: 44px;
    }
  }
</style>
