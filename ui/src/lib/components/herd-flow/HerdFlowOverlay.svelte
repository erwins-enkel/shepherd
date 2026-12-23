<script lang="ts">
  import { fromAction } from "svelte/attachments";
  // The experimental Herd flow view: where every open session is on its way to shipping. A
  // read-only overlay over the app — Board or Continuity layout, shared swimlanes and toggles, a
  // stage-tab list on the phone. All derivation lives in herd-flow.ts; this is the shell.
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { m } from "#lib/paraglide/messages.js";
  import { dialog } from "#lib/a11yDialog.js";
  import type { Session } from "#lib/types.js";
  import {
    FLOW_STAGES,
    flowCards,
    flowLanes,
    flowSummary,
    type FlowCard,
    type FlowColumn,
    type FlowCtx,
    type FlowLaneMode,
  } from "#lib/components/herd-flow.js";
  import { herdFlowPrefs as prefs, type FlowLayout } from "#lib/herd-flow-prefs.svelte.js";
  import HerdFlowSummary from "./HerdFlowSummary.svelte";
  import HerdFlowBoard from "./HerdFlowBoard.svelte";
  import HerdFlowContinuity from "./HerdFlowContinuity.svelte";
  import HerdFlowPhone from "./HerdFlowPhone.svelte";

  let {
    sessions,
    archived,
    ctx,
    mobile,
    onopen,
    onopendone,
    onloadshipped,
    onclose,
  }: {
    /** The live local sessions (the store's list). */
    sessions: Session[];
    /** Recently archived sessions (the Done list) — the shipped ones are picked from it. */
    archived: Session[];
    ctx: FlowCtx;
    mobile: boolean;
    /** Open a live session (closes the view). */
    onopen: (id: string) => void;
    /** Open an archived shipped session in the Done lens (closes the view). */
    onopendone: (id: string) => void;
    /** (Re)load the archived list. */
    onloadshipped: () => void;
    onclose: () => void;
  } = $props();

  onMount(() => onloadshipped());

  // A session archived while the view is open leaves the live list; re-read the Done list so a
  // merged one moves to Shipped instead of vanishing.
  let liveIds = new Set<string>();
  $effect(() => {
    const ids = new Set(sessions.map((s) => s.id));
    const left = [...liveIds].some((id) => !ids.has(id));
    liveIds = ids;
    if (left) onloadshipped();
  });

  const cards = $derived(flowCards(sessions, archived, ctx));
  const summary = $derived(flowSummary(cards));
  const shelvedCount = $derived(cards.filter((c) => c.column === "shelved").length);
  const stations = $derived(FLOW_STAGES.filter((s) => !(prefs.hideShipped && s === "shipped")));
  const columns = $derived<FlowColumn[]>(prefs.showShelved ? ["shelved", ...stations] : stations);
  const whole = $derived(flowLanes(cards, "none", ctx.epics, columns)[0]);
  // Lanes keep every card: their bar and score ignore the toggles, like the header; only their
  // session count follows the shown columns. A lane with no card in a shown column is left out.
  const lanes = $derived(
    flowLanes(cards, prefs.lanes, ctx.epics, columns).filter((l) => l.shown > 0),
  );
  const collapsed = new SvelteSet<string>();

  function toggleLane(key: string) {
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
  }

  function open(card: FlowCard) {
    if (card.archived) onopendone(card.session.id);
    else onopen(card.session.id);
  }

  function setLayout(layout: FlowLayout) {
    prefs.layout = layout;
    prefs.save();
  }

  function setLanes(lanes: FlowLaneMode) {
    prefs.lanes = lanes;
    prefs.save();
  }

  function flip(key: "needsMe" | "hideShipped" | "showShelved") {
    prefs[key] = !prefs[key];
    prefs.save();
  }

  const LAYOUTS: { id: FlowLayout; label: () => string }[] = [
    { id: "board", label: () => m.herdflow_layout_board() },
    { id: "continuity", label: () => m.herdflow_layout_continuity() },
  ];
  const LANE_MODES: { id: FlowLaneMode; label: () => string }[] = [
    { id: "repo", label: () => m.herdflow_lanes_repo() },
    { id: "epic", label: () => m.herdflow_lanes_epic() },
    { id: "none", label: () => m.herdflow_lanes_none() },
  ];
</script>

<div
  class={["overlay", { mobile }]}
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class={["sheet", { mobile }]}
    role="dialog"
    aria-modal="true"
    aria-label={m.herdflow_title()}
    tabindex="-1"
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <header class="head">
      <h2 class="title">{m.herdflow_title()}</h2>
      <span class="badge">{m.herdflow_experimental()}</span>
      <div class="tools">
        {#if !mobile}
          <div class="seg" role="group" aria-label={m.herdflow_layout_label()}>
            {#each LAYOUTS as l (l.id)}
              <button
                type="button"
                aria-pressed={prefs.layout === l.id}
                onclick={() => setLayout(l.id)}
              >
                {l.label()}
              </button>
            {/each}
          </div>
        {/if}
        <div class="seg" role="group" aria-label={m.herdflow_lanes_label()}>
          <span class="seg-label">{m.herdflow_lanes_label()}</span>
          {#each LANE_MODES as l (l.id)}
            <button
              type="button"
              aria-pressed={prefs.lanes === l.id}
              onclick={() => setLanes(l.id)}
            >
              {l.label()}
            </button>
          {/each}
        </div>
        <button
          type="button"
          class="toggle"
          aria-pressed={prefs.needsMe}
          onclick={() => flip("needsMe")}
        >
          {m.herdflow_needs_me()}
        </button>
        <button
          type="button"
          class="toggle"
          aria-pressed={prefs.hideShipped}
          onclick={() => flip("hideShipped")}
        >
          {m.herdflow_hide_shipped()}
        </button>
        <button
          type="button"
          class="toggle"
          aria-pressed={prefs.showShelved}
          onclick={() => flip("showShelved")}
        >
          {m.herdflow_show_shelved({ count: shelvedCount })}
        </button>
      </div>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </header>

    <HerdFlowSummary {summary} compact={mobile} />

    {#if cards.length === 0}
      <p class="empty">{m.herdflow_empty()}</p>
    {:else if mobile}
      <HerdFlowPhone
        {lanes}
        {columns}
        laneMode={prefs.lanes}
        now={ctx.now}
        needsMe={prefs.needsMe}
        onopen={open}
      />
    {:else}
      <div class="scroll">
        {#if prefs.layout === "continuity"}
          <HerdFlowContinuity
            {whole}
            {lanes}
            laneMode={prefs.lanes}
            {stations}
            showShelved={prefs.showShelved}
            needsMe={prefs.needsMe}
            onopen={open}
          />
        {:else}
          <HerdFlowBoard
            {lanes}
            {columns}
            laneMode={prefs.lanes}
            now={ctx.now}
            needsMe={prefs.needsMe}
            {collapsed}
            ontoggle={toggleLane}
            onopen={open}
          />
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
    padding: 24px;
  }
  .overlay.mobile {
    padding: 0;
  }
  .sheet {
    width: 94vw;
    height: 90vh;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .sheet.mobile {
    width: 100%;
    height: 100%;
    border: 0;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--color-line);
  }
  .title {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--color-ink-bright);
  }
  .badge {
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-warn);
    border: 1px solid var(--color-warn);
    border-radius: 2px;
    padding: 1px 5px;
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }
  .sheet.mobile .tools {
    order: 3;
    width: 100%;
    margin-left: 0;
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .seg {
    display: flex;
    align-items: center;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    flex: none;
  }
  .seg-label {
    padding: 0 6px;
    font-size: var(--fs-micro);
    color: var(--color-muted);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .seg button,
  .toggle {
    flex: none;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    padding: 4px 9px;
    min-height: 28px;
    cursor: pointer;
    white-space: nowrap;
  }
  .toggle {
    border: 1px solid var(--color-line);
    border-radius: 2px;
  }
  .seg button:hover,
  .toggle:hover {
    color: var(--color-amber);
  }
  .seg button[aria-pressed="true"],
  .toggle[aria-pressed="true"] {
    color: var(--color-amber);
    background: var(--color-inset);
    box-shadow: inset 0 -2px 0 var(--color-amber);
  }
  .seg button:focus-visible,
  .toggle:focus-visible,
  .x:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .x {
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-lg);
    line-height: 1;
    padding: 2px 6px;
  }
  .sheet.mobile .x {
    margin-left: auto;
  }
  .x:hover {
    color: var(--color-amber);
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .empty {
    padding: 24px 14px;
    color: var(--color-muted);
    font-size: var(--fs-base);
  }
</style>
