<script lang="ts">
  // The Board layout: one column per station (Shelved first when shown), one row per swimlane.
  // A lane header collapses its row to one dot per session.
  import { m } from "#lib/paraglide/messages.js";
  import { formatAgo } from "#lib/format.js";
  import {
    oldestSince,
    type FlowCard,
    type FlowColumn,
    type FlowLane,
    type FlowLaneMode,
  } from "#lib/components/herd-flow.js";
  import { STAGE_HUE, stageHint, stageLabel } from "./labels";
  import HerdFlowCard from "./HerdFlowCard.svelte";
  import HerdFlowDot from "./HerdFlowDot.svelte";
  import HerdFlowLaneHeader from "./HerdFlowLaneHeader.svelte";

  let {
    lanes,
    columns,
    laneMode,
    now,
    needsMe,
    collapsed,
    ontoggle,
    onopen,
  }: {
    lanes: FlowLane[];
    columns: FlowColumn[];
    laneMode: FlowLaneMode;
    now: number;
    /** Needs me filter on: dim every card that is not the operator's turn. */
    needsMe: boolean;
    collapsed: ReadonlySet<string>;
    ontoggle: (key: string) => void;
    onopen: (card: FlowCard) => void;
  } = $props();

  const inColumn = (cards: readonly FlowCard[], c: FlowColumn) =>
    cards.filter((card) => card.column === c);

  const heads = $derived(
    columns.map((c) => {
      const cards = lanes.flatMap((l) => inColumn(l.cards, c));
      const oldest = oldestSince(cards);
      return {
        column: c,
        count: cards.length,
        oldest: oldest == null ? null : formatAgo(now - oldest),
      };
    }),
  );
</script>

<div
  class="board"
  style:--cols={columns.length}
  role="region"
  aria-label={m.herdflow_layout_board()}
>
  {#each heads as h (h.column)}
    <div class="colhead" class:shelved={h.column === "shelved"} style:--hue={STAGE_HUE[h.column]}>
      <span class="cname">{stageLabel(h.column)}</span>
      <span class="ccount mono">{h.count}</span>
      <span class="chint">{stageHint(h.column)}</span>
      {#if h.oldest}<span class="coldest mono">{m.herdflow_oldest({ age: h.oldest })}</span>{/if}
    </div>
  {/each}

  {#each lanes as lane (lane.key)}
    {const open = $derived(!collapsed.has(lane.key))}
    {#if laneMode !== "none"}
      <div class="lanehead">
        <HerdFlowLaneHeader {lane} expanded={open} ontoggle={() => ontoggle(lane.key)} />
      </div>
    {/if}
    {#each columns as c (c)}
      <div class="cell" class:shelved={c === "shelved"} class:dots={!open}>
        {#each inColumn(lane.cards, c) as card (card.session.id)}
          {#if open}
            <HerdFlowCard {card} {laneMode} {now} dim={needsMe && !card.needsMe} {onopen} />
          {:else}
            <HerdFlowDot {card} dim={needsMe && !card.needsMe} {onopen} />
          {/if}
        {/each}
      </div>
    {/each}
  {/each}
</div>

<style>
  .board {
    display: grid;
    grid-template-columns: repeat(var(--cols), minmax(170px, 1fr));
    column-gap: 8px;
    align-content: start;
    padding: 0 14px 14px;
    min-width: min-content;
  }
  .colhead {
    position: sticky;
    top: 0;
    z-index: 1;
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0 8px;
    padding: 10px 2px 8px;
    background: var(--color-panel);
    border-top: 3px solid var(--hue);
    border-bottom: 1px solid var(--color-line);
  }
  .colhead.shelved {
    border-top-style: dashed;
  }
  .cname {
    color: var(--color-ink-bright);
    font-weight: 600;
    font-size: var(--fs-base);
  }
  .ccount {
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .chint,
  .coldest {
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }
  .coldest {
    text-align: right;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .lanehead {
    grid-column: 1 / -1;
    margin-top: 10px;
    border-bottom: 1px solid var(--color-line);
  }
  .cell {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px 0;
    min-width: 0;
  }
  .cell.dots {
    flex-direction: row;
    flex-wrap: wrap;
    align-content: flex-start;
    gap: 8px;
    padding: 8px 4px;
  }
  .cell.shelved {
    border-inline: 1px dashed var(--color-line);
    padding-inline: 4px;
  }
</style>
