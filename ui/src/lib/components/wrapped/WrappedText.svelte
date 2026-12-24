<script lang="ts">
  import type { WrappedCopy } from "./copy";
  import WrappedChart from "./WrappedChart.svelte";

  let { copy, cover }: { copy: WrappedCopy; cover: boolean } = $props();

  /** Figures run from "17" to "Ewe-ltra marathoner": the longer, the smaller, down to wrapping. */
  const size = $derived.by(() => {
    const length = copy.figure?.length ?? 0;
    if (length <= 3) return 132;
    if (length <= 5) return 104;
    if (length <= 7) return 84;
    if (length <= 10) return 58;
    return 46;
  });
</script>

<div class={["text", { cover }]}>
  <h1 tabindex="-1">{copy.title}</h1>
  {#if copy.figure}<p class="figure" style:--size="{size}px">{copy.figure}</p>{/if}
  {#if copy.unit}<p class="unit">{copy.unit}</p>{/if}
  {#each copy.lines as line (line)}<p class="line">{line}</p>{/each}
  {#if copy.bars}<WrappedChart chart={copy.bars} />{/if}
  {#if copy.rows}
    <dl class="rows">
      {#each copy.rows as r (r.label)}
        <div>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      {/each}
    </dl>
  {/if}
  {#if copy.stats?.length}
    <dl class="stats">
      {#each copy.stats as s (s.label)}
        <div>
          <dt>{s.label}</dt>
          <dd class="value">{s.value}</dd>
          {#if s.range}<dd class="range">{s.range}</dd>{/if}
        </div>
      {/each}
    </dl>
  {/if}
  {#if copy.closing}<p class="closing">{copy.closing}</p>{/if}
  {#if copy.notes.length}<p class="note">{copy.notes.join(" ")}</p>{/if}
</div>

<style>
  .text {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 0 24px 12px;
    animation: wrapped-in 320ms ease-out both;
  }
  p,
  h1,
  dl,
  dd {
    margin: 0;
  }
  h1,
  .figure,
  .unit,
  .rows,
  .value,
  .closing {
    font-family: var(--wrapped-display);
    font-weight: 400;
  }
  h1 {
    font-size: 32px;
    line-height: 1.08;
    text-wrap: balance;
    outline: none;
  }
  .cover h1 {
    font-size: 62px;
  }
  .figure {
    color: var(--accent);
    font-size: var(--size);
    padding-bottom: 0.06em;
    line-height: 0.95;
    overflow-wrap: anywhere;
  }
  .unit {
    font-size: 32px;
    line-height: 1.1;
  }
  .line {
    font-size: 18px;
    font-weight: 500;
    line-height: 1.42;
    text-wrap: pretty;
  }
  .closing {
    font-size: 28px;
    line-height: 1.1;
  }
  .note {
    font-size: 13px;
    font-weight: 500;
    line-height: 1.35;
  }
  .rows {
    font-size: 24px;
    line-height: 1.2;
  }
  .rows > div {
    display: flex;
    justify-content: space-between;
    padding: 8px 0;
    border-top: 2px solid var(--ink);
  }
  .stats {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px 16px;
  }
  .stats > div {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .stats dt {
    order: 1;
    font-size: 15px;
    font-weight: 500;
    line-height: 1.25;
  }
  .value {
    color: var(--accent);
    font-size: 32px;
    line-height: 1;
  }
  .range {
    order: 2;
    font-size: 12px;
    line-height: 1.3;
  }
  @keyframes wrapped-in {
    from {
      opacity: 0;
      transform: translate(var(--enter, 0, 14px));
    }
  }
  /* Short phones and landscape: the words get smaller before the hills give up. */
  @container (max-height: 740px) {
    .text {
      gap: 9px;
    }
    h1 {
      font-size: 27px;
    }
    .cover h1 {
      font-size: 50px;
    }
    .figure {
      font-size: calc(var(--size) * 0.72);
    }
    .unit,
    .value,
    .closing {
      font-size: 24px;
    }
    .line {
      font-size: 16px;
      line-height: 1.35;
    }
    .rows {
      font-size: 20px;
    }
    .rows > div {
      padding: 5px 0;
    }
  }
</style>
