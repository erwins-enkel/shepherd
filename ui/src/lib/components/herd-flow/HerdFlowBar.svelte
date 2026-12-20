<script lang="ts">
  // A stacked bar of session counts per station, in station order, each segment in its hue.
  // Decorative structure with one accessible name listing every non-empty segment.
  import { m } from "#lib/paraglide/messages.js";
  import { FLOW_STAGES, type FlowStage } from "#lib/components/herd-flow.js";
  import { STAGE_HUE, stageLabel } from "./labels";

  let { counts, size = "lg" }: { counts: Record<FlowStage, number>; size?: "lg" | "sm" } = $props();

  const segments = $derived(
    FLOW_STAGES.filter((s) => counts[s] > 0).map((s) => ({
      stage: s,
      count: counts[s],
      label: m.herdflow_bar_segment({ stage: stageLabel(s), count: counts[s] }),
    })),
  );
  const label = $derived([m.herdflow_bar_label(), ...segments.map((s) => s.label)].join(", "));
</script>

<span class={["bar", size]} role="img" aria-label={label}>
  {#each segments as seg (seg.stage)}
    <span
      class="seg"
      style:flex-grow={seg.count}
      style:background={STAGE_HUE[seg.stage]}
      title={seg.label}
    ></span>
  {:else}
    <span class="seg empty"></span>
  {/each}
</span>

<style>
  .bar {
    display: flex;
    gap: 1px;
    width: 100%;
    overflow: hidden;
    border-radius: 2px;
    background: var(--color-inset);
  }
  .bar.lg {
    height: 10px;
  }
  .bar.sm {
    height: 5px;
  }
  .seg {
    flex-basis: 0;
    min-width: 3px;
  }
  .seg.empty {
    flex-grow: 1;
    background: transparent;
  }
</style>
