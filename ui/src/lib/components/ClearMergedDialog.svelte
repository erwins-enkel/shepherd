<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Session } from "#lib/types.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { m } from "#lib/paraglide/messages.js";
  import { basename } from "#lib/basename.js";
  import { type IdentityRepo, qualifiedDesig, type RepoResolve } from "#lib/remote-sessions.js";
  import {
    probeCaution,
    scopeClearMerged,
    sumLeftovers,
    type ClearMergedProbes,
  } from "./clear-merged-scope";

  let {
    sessions,
    leftovers,
    probes,
    repoFilter,
    filterName,
    repos,
    resolve,
    onclose,
    onconfirm,
  }: {
    /** Every merged session the server would clear, across all repos — those on connected machines
     *  (#2765) included, labelled with their machine. Current rows: the page maps each merged id to
     *  its live session, so an identity change re-scopes the open dialog. */
    sessions: Session[];
    /** Leftover subprocesses per listed session id, totalled over the batch each action clears. */
    leftovers: Record<string, number>;
    /** Where running processes can't be detected (this host, blind connected machines), so the
     *  leftover totals of their sessions are "unknown" rather than real counts — a 0 must not
     *  read as "nothing is running" (#1923). Cautioned per batch, naming the machine (#3694). */
    probes: ClearMergedProbes;
    /** The herd's repo scope (empty = every repo): the selected chips' keys and every checkout
     *  they cover. The default action clears only the merged sessions it shows; the ones it hides
     *  need the separate "all" action. Matching only — never named from (see `filterName`). */
    repoFilter: ReadonlySet<string>;
    /** The filter's display name as the herd names it: the selected chip's label (`owner/repo`
     *  where names collide), or "N repos" for several chips. */
    filterName: string;
    /** This host's repos: their project slugs keep another machine's sessions under the filter,
     *  as the herd does. */
    repos: readonly IdentityRepo[];
    /** The herd's identity resolver, for the hidden repos' summary only — the default batch is
     *  matched by reported identities. */
    resolve: RepoResolve;
    onclose: () => void;
    /** Clear the given sessions (worktree + agent + merged branch). `scope` is the repo scope the
     *  default action was chosen under, so the page re-checks the batch against it right before
     *  each request; null for "all". */
    onconfirm: (ids: string[], scope: ReadonlySet<string> | null) => void;
  } = $props();

  const scope = $derived(scopeClearMerged(sessions, repoFilter, repos, resolve));
  const insideLeftovers = $derived(sumLeftovers(scope.inside, leftovers));
  const outsideLeftovers = $derived(sumLeftovers(scope.outside, leftovers));
  // The default action's batch is cautioned in the main area; the hidden repos' box adds only
  // what that caution doesn't already name.
  const insideBlind = $derived(probeCaution(scope.inside, probes));
  const outsideBlind = $derived(probeCaution(scope.outside, probes, insideBlind));
  // "shepherd 5 · BarTab 1": repo names and counts are data, not copy.
  const outsideSummary = $derived(
    scope.outsideRepos.map((r) => `${r.name} ${r.count}`).join(" · "),
  );
  let expanded = $state(false);
  // Hovering or focusing "all" marks the hidden-repo box it would add. Restyle and a same-length
  // relabel only — a layout shift here would move the very button under the pointer.
  let armed = $state(false);
</script>

{#snippet blind(where: { here: boolean; machines: string[] }, cls: string)}
  {#if where.here}
    <p class={cls}>{m.clearmerged_probes_unavailable()}</p>
  {/if}
  {#if where.machines.length > 0}
    <p class={cls}>
      {m.clearmerged_probes_unavailable_machines({ machines: where.machines.join(", ") })}
    </p>
  {/if}
{/snippet}

<div
  class="overlay"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class={["card", { scoped: scope.outside.length > 0 }]}
    role="dialog"
    aria-modal="true"
    aria-label={m.clearmerged_title()}
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <div class="chead">
      <span class="micro">{m.clearmerged_title()}</span>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </div>

    {#if scope.outside.length > 0}
      <p class="desc">
        {m.clearmerged_scoped_desc({ repo: filterName, count: scope.inside.length })}
      </p>
    {:else}
      <p class="desc">{m.clearmerged_desc({ count: sessions.length })}</p>
    {/if}

    {#if scope.inside.length > 0}
      <div class="rows">
        {#each scope.inside as s (s.id)}
          <div class="row">
            <span class="desig">{qualifiedDesig(s)}</span>
            <span class="nm">{s.name}</span>
          </div>
        {/each}
      </div>
    {/if}

    {#if insideLeftovers > 0}
      <p class="warn">{m.clearmerged_leftovers({ count: insideLeftovers })}</p>
    {/if}

    {#if scope.outside.length > 0}
      <div class={["outside", { armed }]}>
        <button
          type="button"
          class="disc"
          aria-expanded={expanded}
          onclick={() => (expanded = !expanded)}
        >
          <span class="chev" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span class="disc-text">
            <span class="disc-head">
              {armed
                ? m.clearmerged_outside_armed({ count: scope.outside.length })
                : m.clearmerged_outside({ count: scope.outside.length })}
            </span>
            <span class="disc-repos">{outsideSummary}</span>
          </span>
        </button>
        {#if outsideLeftovers > 0}
          <p class="warn nested-warn">
            {m.clearmerged_outside_leftovers({ count: outsideLeftovers })}
          </p>
        {/if}
        {@render blind(outsideBlind, "warn nested-warn")}
        {#if expanded}
          <div class="rows nested">
            {#each scope.outside as s (s.id)}
              <div class="row">
                <span class="desig">{qualifiedDesig(s)}</span>
                <span class="nm">{s.name}</span>
                <span class="repo">{basename(s.repoPath)}</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    <!-- OUTSIDE the count guard: the caution exists precisely for the host that reports 0. -->
    {@render blind(insideBlind, "warn")}

    <div class="actions">
      <button type="button" class="ghost" onclick={onclose}>{m.common_cancel()}</button>
      {#if scope.outside.length > 0}
        <button
          type="button"
          class="ghost all"
          onmouseenter={() => (armed = true)}
          onmouseleave={() => (armed = false)}
          onfocus={() => (armed = true)}
          onblur={() => (armed = false)}
          onclick={() =>
            onconfirm(
              sessions.map((s) => s.id),
              null,
            )}
        >
          {m.clearmerged_confirm_all({ count: sessions.length })}
        </button>
      {/if}
      <button
        type="button"
        class="run"
        disabled={scope.inside.length === 0}
        onclick={() =>
          onconfirm(
            scope.inside.map((s) => s.id),
            repoFilter,
          )}
      >
        {m.clearmerged_confirm({ count: scope.inside.length })}
      </button>
    </div>
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
  }
  .card {
    width: min(var(--card-w, 440px), 92vw);
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  /* Room for three actions in one row once the hidden repos add a second decommission choice. */
  .scoped {
    --card-w: 520px;
  }
  .chead {
    display: flex;
    align-items: center;
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .desc {
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.4;
  }
  .rows {
    border: 1px solid var(--color-line);
    background: var(--color-inset);
    border-radius: 2px;
    display: flex;
    flex-direction: column;
    max-height: 200px;
    overflow-y: auto;
  }
  .row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .row:last-child {
    border-bottom: 0;
  }
  .desig {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    color: var(--color-blue);
  }
  .nm {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .repo {
    margin-left: auto;
    flex-shrink: 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .outside {
    border: 1px solid var(--color-line);
    background: var(--color-inset);
    border-radius: 2px;
  }
  .outside.armed {
    border-color: var(--color-amber);
  }
  .disc {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    padding: 10px;
    background: transparent;
    border: 0;
    color: var(--color-ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .chev {
    color: var(--color-muted);
  }
  .disc-text {
    display: flex;
    flex-direction: column;
    gap: 3px;
    flex: 1;
    min-width: 0;
  }
  .disc-head {
    font-size: var(--fs-base);
  }
  .armed .disc-head {
    color: var(--color-amber);
  }
  .disc-repos {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .rows.nested {
    border: 0;
    border-top: 1px solid var(--color-line);
    border-radius: 0;
  }
  .nested .nm {
    color: var(--color-muted);
  }
  .armed .nested .nm {
    color: var(--color-ink-bright);
  }
  .warn {
    margin: 0;
    color: var(--color-amber);
    font-size: var(--fs-meta);
    line-height: 1.4;
  }
  .nested-warn {
    padding: 0 10px 10px 28px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
  /* With an "all" action, cancel parks left and the two decommission choices sit together. */
  .all {
    margin-left: auto;
  }
  .ghost,
  .run {
    border: 1px solid var(--color-line-bright);
    background: transparent;
    color: var(--color-ink);
    padding: 9px 14px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
  }
  .run {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .run:disabled {
    opacity: 0.5;
    cursor: default;
  }
  @media (max-width: 768px) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
    }
    .card {
      width: 100%;
      height: 100dvh;
      /* clear the status bar / Dynamic Island in a standalone PWA (#3795) */
      padding-top: calc(16px + env(safe-area-inset-top));
      /* clear the home indicator / landscape notch in a standalone PWA (#3798) */
      padding-right: calc(16px + env(safe-area-inset-right));
      padding-bottom: calc(16px + env(safe-area-inset-bottom));
      padding-left: calc(16px + env(safe-area-inset-left));
      border: 0;
      overflow-y: auto;
    }
  }
</style>
