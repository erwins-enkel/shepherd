<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import { bandLabel } from "./guardrail-titles";
  import { bandColor } from "./readiness-overview-view";
  import { scoreBand } from "./readiness-view";

  // Solid up to the score, outlined up to what it was before the new checks.
  let { score, before }: { score: number; before: number } = $props();

  const band = $derived(scoreBand(score));
  const dropped = $derived(before > score);
  const label = $derived(
    dropped
      ? m.readiness_ov_bar_aria_before({ score, band: bandLabel(band), before })
      : m.readiness_ov_bar_aria({ score, band: bandLabel(band) }),
  );
</script>

<div class="score" style:--hue={bandColor(band)}>
  <span class="bar" role="img" aria-label={label}>
    <span class="now" style:width="{score}%"></span>
    {#if dropped}
      <span class="was" style:left="{score}%" style:width="{before - score}%"></span>
    {/if}
  </span>
  <span class="num">{score}</span>
  <span class="before">{dropped ? m.readiness_ov_was({ score: before }) : ""}</span>
</div>

<style>
  .score {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    font-variant-numeric: tabular-nums;
  }
  .bar {
    position: relative;
    flex: 1 1 auto;
    min-width: 40px;
    height: 6px;
    background: var(--color-inset);
    border-bottom: 1px solid var(--color-line-bright);
  }
  .now,
  .was {
    position: absolute;
    top: 0;
    bottom: 0;
  }
  .now {
    left: 0;
    background: var(--hue);
  }
  .was {
    box-sizing: border-box;
    border: 1px solid var(--color-muted);
    border-left: 0;
  }
  .num {
    flex: 0 0 26px;
    text-align: right;
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--hue);
  }
  .before {
    flex: 0 0 5.5em;
    white-space: nowrap;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
</style>
