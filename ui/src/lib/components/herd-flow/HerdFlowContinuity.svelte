<script lang="ts">
  // The Continuity layout: rows Whole herd + one per lane, the stations as columns. Each session
  // is a dot at its station on the row's rail; a tick under the rail marks the row's centre of
  // mass with its percent. Shelved, when shown, is a separate dashed station off the rail.
  import { m } from "#lib/paraglide/messages.js";
  import {
    FLOW_STAGES,
    type FlowCard,
    type FlowColumn,
    type FlowLane,
    type FlowLaneMode,
    type FlowStage,
  } from "#lib/components/herd-flow.js";
  import { STAGE_HUE, laneName, stageLabel } from "./labels";
  import HerdFlowDot from "./HerdFlowDot.svelte";
  import HerdFlowLaneHeader from "./HerdFlowLaneHeader.svelte";

  let {
    whole,
    lanes,
    laneMode,
    stations,
    showShelved,
    needsMe,
    onopen,
  }: {
    /** The Whole herd row (every card). */
    whole: FlowLane;
    lanes: FlowLane[];
    laneMode: FlowLaneMode;
    /** The rail's stations (Shipped dropped while Hide shipped is on). */
    stations: FlowStage[];
    showShelved: boolean;
    needsMe: boolean;
    onopen: (card: FlowCard) => void;
  } = $props();

  const rows = $derived(laneMode === "none" ? [whole] : [whole, ...lanes]);
  const at = (lane: FlowLane, c: FlowColumn) => lane.cards.filter((card) => card.column === c);
  /** The tick's position along the rail (0..1): the row's mean station index over the full
   *  Planning→Shipped scale, mapped onto the stations on screen. */
  function tick(lane: FlowLane): number | null {
    if (lane.summary.pct == null || stations.length < 2) return null;
    const index = (lane.summary.pct / 100) * (FLOW_STAGES.length - 1);
    return Math.min(1, index / (stations.length - 1));
  }
</script>

<div
  class="cont"
  class:shelf={showShelved}
  style:--stations={stations.length}
  role="region"
  aria-label={m.herdflow_layout_continuity()}
>
  <div class="corner"></div>
  {#if showShelved}
    <div class="station-head shelved" style:--hue={STAGE_HUE.shelved}>{stageLabel("shelved")}</div>
  {/if}
  <div class="rail-head">
    {#each stations as st (st)}
      <div class="station-head" style:--hue={STAGE_HUE[st]}>{stageLabel(st)}</div>
    {/each}
  </div>

  {#each rows as lane (lane.key)}
    {const t = $derived(tick(lane))}
    <div class="label"><HerdFlowLaneHeader {lane} /></div>
    {#if showShelved}
      <div class="shelf-cell">
        {#each at(lane, "shelved") as card (card.session.id)}
          <HerdFlowDot {card} dim={needsMe && !card.needsMe} {onopen} />
        {/each}
      </div>
    {/if}
    <div
      class="rail"
      role="group"
      aria-label={lane.summary.pct == null
        ? laneName(lane)
        : m.herdflow_rail_label({ lane: laneName(lane), pct: lane.summary.pct })}
    >
      <span class="line" aria-hidden="true"></span>
      {#each stations as st (st)}
        {const here = $derived(at(lane, st))}
        <div class="stop" style:--hue={STAGE_HUE[st]}>
          {#if here.length === 0}
            <span class="pin" aria-hidden="true"></span>
          {:else}
            <div class="dots">
              {#each here as card (card.session.id)}
                <HerdFlowDot {card} dim={needsMe && !card.needsMe} {onopen} />
              {/each}
            </div>
          {/if}
        </div>
      {/each}
      {#if t != null}
        <span class="tick" style:--t={t} aria-hidden="true">
          <span class="tick-label mono">{lane.summary.pct}%</span>
        </span>
      {/if}
    </div>
  {/each}
</div>

<style>
  .cont {
    display: grid;
    grid-template-columns: minmax(180px, 260px) minmax(calc(var(--stations) * 96px), 1fr);
    gap: 0 12px;
    padding: 0 14px 14px;
    align-items: stretch;
    min-width: min-content;
  }
  .cont.shelf {
    grid-template-columns:
      minmax(180px, 260px) minmax(96px, 120px)
      minmax(calc(var(--stations) * 96px), 1fr);
  }
  .corner {
    position: sticky;
    top: 0;
    background: var(--color-panel);
  }
  .rail-head {
    position: sticky;
    top: 0;
    z-index: 1;
    display: grid;
    grid-template-columns: repeat(var(--stations), 1fr);
    background: var(--color-panel);
  }
  .station-head {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 10px 4px 8px;
    text-align: center;
    color: var(--color-ink-bright);
    font-weight: 600;
    font-size: var(--fs-meta);
    background: var(--color-panel);
    border-top: 3px solid var(--hue);
    border-bottom: 1px solid var(--color-line);
  }
  .station-head.shelved {
    border-top-style: dashed;
  }
  .label {
    padding: 14px 0 10px;
    border-bottom: 1px solid var(--color-line);
    min-width: 0;
  }
  .shelf-cell {
    display: flex;
    flex-wrap: wrap;
    align-content: flex-start;
    justify-content: center;
    gap: 6px;
    padding: 14px 6px 10px;
    border: 1px dashed var(--color-line);
    border-top: 0;
  }
  .rail {
    position: relative;
    display: grid;
    grid-template-columns: repeat(var(--stations), 1fr);
    padding: 14px 0 30px;
    border-bottom: 1px solid var(--color-line);
  }
  /* The rail: from the first station's centre to the last's. */
  .line {
    position: absolute;
    top: 19px;
    left: calc(100% / var(--stations) / 2);
    right: calc(100% / var(--stations) / 2);
    height: 2px;
    background: var(--color-line-bright);
  }
  /* Stations sit ON the rail: the first row of dots (12px) — or the empty-station pin — is
     centred on the line (rail padding 14px + 6px = 20px, the line spans 19–21px). */
  .stop {
    position: relative;
    display: flex;
    justify-content: center;
    min-width: 0;
  }
  .pin {
    width: 10px;
    height: 10px;
    margin-top: 1px;
    border-radius: 50%;
    border: 2px solid var(--hue);
    background: var(--color-panel);
  }
  .dots {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 6px;
    padding: 0 4px;
  }
  .tick {
    position: absolute;
    bottom: 6px;
    left: calc(100% / var(--stations) / 2 + (100% - 100% / var(--stations)) * var(--t));
    width: 2px;
    height: 10px;
    background: var(--color-ink-bright);
  }
  .tick-label {
    position: absolute;
    top: -1px;
    left: 6px;
    font-size: var(--fs-micro);
    color: var(--color-ink-bright);
    white-space: nowrap;
  }
  .mono {
    font-family: var(--font-mono);
  }
</style>
