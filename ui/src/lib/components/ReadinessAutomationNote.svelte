<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ScoredRepo } from "#lib/types.js";
  import { atRisk } from "./readiness-overview-view";

  // "Auto-drain on" etc.; with a warning mark when the repo also misses a core check.
  let { repo }: { repo: ScoredRepo } = $props();

  const text = $derived.by(() => {
    if (repo.autoDrain && repo.autoMerge) return m.readiness_ov_drain_merge();
    if (repo.autoDrain) return m.readiness_ov_drain();
    return repo.autoMerge ? m.readiness_ov_merge() : null;
  });
  const risk = $derived(atRisk(repo));
</script>

{#if text}
  <span class={["auto", { risk }]}>
    {#if risk}
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M6 1.2L11.2 10.6H.8z" stroke="currentColor" stroke-width="1.2" />
        <path d="M6 4.6v3M6 8.6v.9" stroke="currentColor" stroke-width="1.2" />
      </svg>
    {/if}
    {text}
  </span>
{/if}

<style>
  .auto {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .risk {
    color: var(--color-ink);
  }
  svg {
    flex-shrink: 0;
    color: var(--color-warn);
  }
</style>
