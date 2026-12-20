<script lang="ts">
  // Phone layout: a scrollable row of stage chips with counts; the chosen station's cards listed
  // below, grouped by lane.
  import { m } from "#lib/paraglide/messages.js";
  import type { FlowCard, FlowColumn, FlowLane, FlowLaneMode } from "#lib/components/herd-flow.js";
  import { STAGE_HUE, laneName, stageLabel } from "./labels";
  import HerdFlowCard from "./HerdFlowCard.svelte";

  let {
    lanes,
    columns,
    laneMode,
    now,
    needsMe,
    onopen,
  }: {
    lanes: FlowLane[];
    columns: FlowColumn[];
    laneMode: FlowLaneMode;
    now: number;
    needsMe: boolean;
    onopen: (card: FlowCard) => void;
  } = $props();

  const inColumn = (cards: readonly FlowCard[], c: FlowColumn) =>
    cards.filter((card) => card.column === c);
  const counts = $derived(
    new Map(columns.map((c) => [c, lanes.reduce((n, l) => n + inColumn(l.cards, c).length, 0)])),
  );

  let picked = $state<FlowColumn | null>(null);
  // The chosen station, else the first in-play one with sessions (else the first station) — a
  // station that a toggle just hid falls back the same way.
  const active = $derived(
    picked && columns.includes(picked)
      ? picked
      : (columns.find((c) => c !== "shelved" && (counts.get(c) ?? 0) > 0) ??
          columns.find((c) => c !== "shelved") ??
          columns[0]),
  );
  const groups = $derived(
    lanes
      .map((lane) => ({ lane, cards: inColumn(lane.cards, active) }))
      .filter((g) => g.cards.length > 0),
  );
</script>

<div class="phone">
  <div class="chips" role="group" aria-label={m.herdflow_stage_tabs()}>
    {#each columns as c (c)}
      <button
        type="button"
        class="chip"
        class:shelved={c === "shelved"}
        style:--hue={STAGE_HUE[c]}
        aria-pressed={c === active}
        onclick={() => (picked = c)}
      >
        <span>{stageLabel(c)}</span>
        <span class="n">{counts.get(c) ?? 0}</span>
      </button>
    {/each}
  </div>
  <div class="list">
    {#each groups as g (g.lane.key)}
      <section class="group">
        {#if laneMode !== "none"}
          <h3 class="gh" class:mono={g.lane.kind === "repo"}>{laneName(g.lane)}</h3>
        {/if}
        {#each g.cards as card (card.session.id)}
          <HerdFlowCard {card} {laneMode} {now} dim={needsMe && !card.needsMe} {onopen} />
        {/each}
      </section>
    {:else}
      <p class="empty">{m.herdflow_empty()}</p>
    {/each}
  </div>
</div>

<style>
  .phone {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 8px 12px;
    border-bottom: 1px solid var(--color-line);
    scrollbar-width: none;
  }
  .chip {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 0 10px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: var(--radius-chip);
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-base);
    cursor: pointer;
  }
  /* the station's hue, as on the board's column heads */
  .chip::before {
    content: "";
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--hue);
  }
  .chip.shelved::before {
    background: transparent;
    border: 1px dashed var(--hue);
  }
  .chip[aria-pressed="true"] {
    color: var(--color-ink-bright);
    background: var(--color-inset);
    border-color: var(--color-line-bright);
  }
  .chip:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .n {
    font-family: var(--font-mono);
  }
  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .gh {
    margin: 0;
    font-size: var(--fs-meta);
    font-weight: 600;
    color: var(--color-muted);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .empty {
    color: var(--color-muted);
    font-size: var(--fs-base);
  }
</style>
