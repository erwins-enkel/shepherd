<script lang="ts">
  // Phone layout: a scrollable row of stage chips with counts; the chosen station's cards listed
  // below, grouped by lane. A sideways swipe over the list pages to the neighbouring station.
  import { m } from "#lib/paraglide/messages.js";
  import type { FlowCard, FlowColumn, FlowLane, FlowLaneMode } from "#lib/components/herd-flow.js";
  import { STAGE_HUE, laneName, stageLabel } from "./labels";
  import HerdFlowCard from "./HerdFlowCard.svelte";
  import { swipePaging } from "../swipe-paging";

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
  const index = $derived(columns.indexOf(active));

  let chipsEl = $state<HTMLElement>();
  let listEl = $state<HTMLElement>();
  let listX = $state(0); // rubber-banded swipe offset (px, signed)

  // Pick a station: bring its chip into view and start its list at the top.
  function pick(c: FlowColumn) {
    picked = c;
    chipsEl?.querySelector(`[data-col="${c}"]`)?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
    if (listEl) listEl.scrollTop = 0;
  }

  const listSwipe = swipePaging({
    canPrev: () => index > 0,
    canNext: () => index < columns.length - 1,
    onprev: () => pick(columns[index - 1]),
    onnext: () => pick(columns[index + 1]),
    onoffset: (px) => (listX = px),
  });

  const groups = $derived(
    lanes
      .map((lane) => ({ lane, cards: inColumn(lane.cards, active) }))
      .filter((g) => g.cards.length > 0),
  );
</script>

<div class="phone">
  <div class="chips" bind:this={chipsEl} role="group" aria-label={m.herdflow_stage_tabs()}>
    {#each columns as c (c)}
      <button
        type="button"
        class="chip"
        data-col={c}
        class:shelved={c === "shelved"}
        style:--hue={STAGE_HUE[c]}
        aria-pressed={c === active}
        onclick={() => pick(c)}
      >
        <span>{stageLabel(c)}</span>
        <span class="n">{counts.get(c) ?? 0}</span>
      </button>
    {/each}
  </div>
  <div
    class="list"
    class:swiping={listX !== 0}
    bind:this={listEl}
    style:transform={listX ? `translateX(${listX}px)` : undefined}
    {@attach listSwipe}
  >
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
    overflow-x: hidden;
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
    transition: transform 0.18s ease-out;
  }
  /* mid-swipe: follows the finger 1:1 */
  .list.swiping {
    transition: none;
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
