<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";

  let { ov }: { ov: ReadinessOverviewState } = $props();
  const unscored = $derived(ov.overview?.repos.filter((r) => r.status === "not_scored").length);
</script>

<footer>
  <span>
    {#if unscored}
      {m.readiness_ov_unscored({ count: unscored })}
    {:else if unscored === 0 && ov.scored.length}
      {m.readiness_ov_all_scored()}
    {/if}
  </span>
  <button type="button" disabled={ov.loading} onclick={() => ov.rescan()}>
    {ov.loading ? m.readiness_ov_loading() : m.readiness_ov_rescan()}
  </button>
</footer>

<style>
  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 24px;
    flex-shrink: 0;
    padding: 8px 16px;
    border-top: 1px solid var(--color-line);
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  button {
    min-height: 32px;
    padding: 0 12px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    cursor: pointer;
    touch-action: manipulation;
  }
  button:hover:not(:disabled) {
    background: var(--color-hover);
  }
  button:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  @media (pointer: coarse) {
    button {
      min-height: 44px;
    }
  }
</style>
