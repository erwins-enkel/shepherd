<script lang="ts">
  import type { Snippet } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";

  // Loading, load failure and "nothing scored"; otherwise the layout passed as children.
  let { ov, children }: { ov: ReadinessOverviewState; children: Snippet } = $props();
</script>

{#if ov.loadError}
  <div class="state error" role="alert">
    {m.readiness_ov_load_error()}
    <button type="button" onclick={() => ov.rescan()}>{m.readiness_ov_retry()}</button>
  </div>
{:else if !ov.overview}
  <div class="state" role="status">{m.readiness_ov_loading()}</div>
{:else if ov.scored.length === 0}
  <div class="state">{m.readiness_ov_no_repos()}</div>
{:else}
  {@render children()}
{/if}

<style>
  .state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 40px 16px;
    color: var(--color-muted);
    text-align: center;
  }
  .error {
    color: var(--color-red);
  }
  button {
    min-height: 40px;
    padding: 0 14px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    cursor: pointer;
  }
  button:hover {
    background: var(--color-hover);
  }
  @media (pointer: coarse) {
    button {
      min-height: 44px;
    }
  }
</style>
