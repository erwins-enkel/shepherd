<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";
  import type { CheckTier, OverviewCheck } from "#lib/types.js";
  import { guardrailTitle } from "./guardrail-titles";
  import { gapsByTier, minorOf } from "./readiness-overview-view";
  import { listText } from "./readiness-overview-text";

  // "Fix one check everywhere": every check some repo misses, by tier, with how many miss it.
  let { ov, onpick }: { ov: ReadinessOverviewState; onpick: (check: OverviewCheck) => void } =
    $props();

  const gaps = $derived(gapsByTier(ov.overview?.checks ?? []));
  const versions = $derived(listText((ov.overview?.newVersions ?? []).map(minorOf)));
  const empty = $derived(!gaps.new.length && !gaps.core.length && !gaps.smaller.length);

  function tierTitle(tier: CheckTier): string {
    if (tier === "new") return m.readiness_ov_tier_new({ versions });
    return tier === "core" ? m.readiness_ov_tier_core() : m.readiness_ov_tier_smaller();
  }
  function hint(c: OverviewCheck): string | null {
    if (c.becomesCoreNext) return m.readiness_ov_core_next();
    return c.operatorOnly ? m.readiness_ov_operator_hint() : null;
  }
</script>

{#snippet group(tier: CheckTier)}
  {#if gaps[tier].length}
    <section>
      <div class="head">
        <h3>{tierTitle(tier)}</h3>
        <span>{m.readiness_ov_repos_missing()}</span>
      </div>
      {#each gaps[tier] as c (c.id)}
        <button
          class="check"
          type="button"
          aria-pressed={ov.pick?.id === c.id && ov.pick.tier === c.tier}
          onclick={() => onpick(c)}
        >
          <span class="row">
            <span>
              {guardrailTitle(c.id)}
              {#if hint(c)}<span class="hint">{hint(c)}</span>{/if}
            </span>
            <span class="count">
              <strong>{c.missing}</strong>
              {m.readiness_ov_of({ count: c.applicable })}
            </span>
          </span>
          <span class="track" aria-hidden="true">
            <span style:width="{(100 * c.missing) / c.applicable}%"></span>
          </span>
        </button>
      {/each}
    </section>
  {/if}
{/snippet}

<div class="checks">
  {#if empty}<p>{m.readiness_ov_no_gaps()}</p>{/if}
  {@render group("new")}
  {@render group("core")}
  {#if gaps.smaller.length}
    <button
      class="fold"
      type="button"
      aria-expanded={ov.showSmaller}
      onclick={() => (ov.showSmaller = !ov.showSmaller)}
    >
      {ov.showSmaller
        ? m.readiness_ov_hide_smaller()
        : m.readiness_ov_show_smaller({ count: gaps.smaller.length })}
    </button>
    {#if ov.showSmaller}{@render group("smaller")}{/if}
  {/if}
</div>

<style>
  .checks {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  p {
    margin: 0;
    padding: 0 16px;
    color: var(--color-muted);
  }
  section {
    display: flex;
    flex-direction: column;
  }
  .head {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 0 16px 6px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  h3 {
    margin: 0;
    font-size: inherit;
    font-weight: 500;
  }
  .check {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 8px 16px;
    background: transparent;
    border: 0;
    border-top: 1px solid var(--color-line);
    color: var(--color-ink);
    font-size: var(--fs-base);
    text-align: left;
    cursor: pointer;
    touch-action: manipulation;
  }
  .check:hover {
    background: var(--color-hover);
  }
  .check[aria-pressed="true"] {
    background: var(--color-sel);
    color: var(--color-ink-bright);
  }
  .check:focus-visible,
  .fold:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: -2px;
  }
  .row {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  .hint {
    display: block;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .count {
    white-space: nowrap;
    color: var(--color-muted);
    font-variant-numeric: tabular-nums;
  }
  strong {
    color: var(--color-ink-bright);
    font-weight: 600;
  }
  .track {
    display: block;
    height: 3px;
    background: var(--color-line);
  }
  .track > span {
    display: block;
    height: 100%;
    background: var(--color-muted);
  }
  .fold {
    align-self: flex-start;
    min-height: 32px;
    margin: 0 16px 12px;
    padding: 0 12px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    cursor: pointer;
    touch-action: manipulation;
  }
  .fold:hover {
    background: var(--color-hover);
  }
  @media (pointer: coarse) {
    .check {
      min-height: 52px;
      justify-content: center;
    }
    .fold {
      min-height: 44px;
    }
  }
</style>
