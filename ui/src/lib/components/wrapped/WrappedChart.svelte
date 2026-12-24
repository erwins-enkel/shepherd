<script lang="ts">
  import { count } from "#lib/wrapped.js";
  import type { WrappedBars } from "./copy";

  let { chart }: { chart: WrappedBars } = $props();

  const max = $derived(Math.max(...chart.bars.map((b) => b.value)));
  /** A year of months has less room per label than a few of them. */
  const dense = $derived(chart.bars.length > 8);
</script>

<div role="img" aria-label={chart.summary}>
  <div class={["bars", { dense, labelled: !chart.axis }]}>
    {#each chart.bars as bar, i (i)}
      <div class="bar">
        {#if bar.label}<span>{count(bar.value)}</span>{/if}
        <!-- A counted bar never rounds away to nothing, an empty one stays empty. -->
        <span
          class={["fill", { lit: bar.lit }]}
          style:height="{bar.value === 0 ? 0 : Math.max(4, (bar.value / max) * 96)}px"
        ></span>
        {#if bar.label}<span>{bar.label}</span>{/if}
      </div>
    {/each}
  </div>
  {#if chart.axis}
    <div class="axis">
      {#each chart.axis as tick (tick)}<span>{tick}</span>{/each}
    </div>
  {/if}
</div>

<style>
  .bars {
    display: flex;
    align-items: flex-end;
    gap: 3px;
    min-height: 96px;
  }
  .bar {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    font-size: 13px;
    font-weight: 600;
    line-height: 1.2;
  }
  .labelled {
    gap: 6px;
  }
  .labelled.dense {
    gap: 2px;
  }
  .dense .bar {
    font-size: 10px;
  }
  .fill {
    width: 100%;
    border-radius: 4px 4px 1px 1px;
    background: var(--bar);
  }
  .labelled .fill {
    border-radius: 12px 12px 3px 3px;
  }
  .lit {
    background: var(--bar-lit);
  }
  .axis {
    display: flex;
    justify-content: space-between;
    margin-top: 6px;
    font-size: 13px;
    font-weight: 600;
  }
</style>
