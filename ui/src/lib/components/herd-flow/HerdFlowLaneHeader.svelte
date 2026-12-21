<script lang="ts">
  // A swimlane's name and readout: how many of its sessions are shown, how many need the operator, a mini stacked
  // bar and how far the lane has come. Rendered as the lane's collapse toggle on the board and as
  // a static label in the Continuity rows.
  import { m } from "#lib/paraglide/messages.js";
  import type { FlowLane } from "#lib/components/herd-flow.js";
  import DisclosureChevron from "#lib/components/DisclosureChevron.svelte";
  import HerdFlowBar from "./HerdFlowBar.svelte";

  let {
    lane,
    expanded = undefined,
    ontoggle = undefined,
  }: {
    lane: FlowLane;
    /** Present with `ontoggle`: the header is the lane's collapse button. */
    expanded?: boolean;
    ontoggle?: () => void;
  } = $props();
</script>

{#snippet body()}
  {#if ontoggle}<DisclosureChevron open={expanded ?? true} />{/if}
  <span class="name">
    {#if lane.kind === "repo"}
      <span class="mono">{lane.name}</span>
    {:else if lane.kind === "epic"}
      <span class="mono">#{lane.epic}</span>
      <span class="ttl">{lane.name}</span>
      <span class="mono repo">{lane.repo}</span>
    {:else if lane.kind === "noEpic"}
      {m.herdflow_lane_no_epic()}
    {:else}
      {m.herdflow_lane_all()}
    {/if}
  </span>
  <span class="count mono">{m.herdflow_lane_count({ count: lane.shown })}</span>
  {#if lane.summary.needYou > 0}
    <span class="need">{m.herdflow_lane_need_you({ count: lane.summary.needYou })}</span>
  {/if}
  <span class="mini"><HerdFlowBar counts={lane.summary.counts} size="sm" /></span>
  {#if lane.summary.pct != null}
    <span class="pct mono">{m.herdflow_lane_pct({ pct: lane.summary.pct })}</span>
  {/if}
{/snippet}

{#if ontoggle}
  <button type="button" class="lane-head" aria-expanded={expanded} onclick={ontoggle}>
    {@render body()}
  </button>
{:else}
  <div class="lane-head static">{@render body()}</div>
{/if}

<style>
  .lane-head {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-width: 0;
    padding: 6px 8px;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    text-align: left;
  }
  button.lane-head {
    cursor: pointer;
  }
  button.lane-head:hover {
    color: var(--color-ink-bright);
  }
  button.lane-head:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .static {
    flex-wrap: wrap;
    gap: 4px 10px;
    padding: 0;
  }
  .name {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    color: var(--color-ink-bright);
    font-weight: 600;
  }
  .ttl {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .repo {
    color: var(--color-muted);
    font-weight: 400;
  }
  .need {
    color: var(--color-amber);
    white-space: nowrap;
  }
  .count,
  .pct {
    white-space: nowrap;
  }
  .mini {
    flex: 0 1 120px;
    min-width: 48px;
  }
</style>
