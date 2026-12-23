<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { m } from "#lib/paraglide/messages.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import type { ReposView } from "./readiness-overview-view";

  // "All repos | Readiness" — what the Repos dialog shows while no repo is open.
  let {
    view,
    behind,
    mobile = false,
    onview,
  }: {
    view: ReposView;
    /** Repos missing core checks; null while unknown (loading, failed) → no count, never 0. */
    behind: number | null;
    mobile?: boolean;
    onview: (view: ReposView) => void;
  } = $props();
</script>

<nav class={["rvs", mobile && "mobile"]} aria-label={m.repos_view_aria()}>
  <button
    type="button"
    aria-current={view === "repos" ? "page" : undefined}
    onclick={() => onview("repos")}
  >
    {m.repos_view_all()}
  </button>
  <button
    type="button"
    aria-current={view === "readiness" ? "page" : undefined}
    aria-label={behind === null ? undefined : m.repos_view_readiness_count_aria({ count: behind })}
    onclick={() => onview("readiness")}
    {@attach fromAction(coachTarget, () => "readiness-overview")}
  >
    {m.repos_view_readiness()}
    {#if behind !== null}<span class="count">{behind}</span>{/if}
  </button>
</nav>

<style>
  .rvs {
    display: flex;
    flex-shrink: 0;
    gap: 4px;
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    padding: 0 12px;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    white-space: nowrap;
    cursor: pointer;
    touch-action: manipulation;
  }
  button:hover {
    color: var(--color-ink-bright);
  }
  button:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 1px;
  }
  button[aria-current="page"] {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .count {
    font-variant-numeric: tabular-nums;
  }
  .mobile {
    border-bottom: 1px solid var(--color-line);
  }
  .mobile button {
    min-height: 44px;
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    font-size: var(--fs-base);
  }
  .mobile button[aria-current="page"] {
    border-color: var(--color-amber);
  }
</style>
