<script lang="ts">
  // One session on the board. The whole card is the button that opens the session; its text is
  // the accessible name (designation, title, whose turn, the flag, meta and age).
  import { m } from "#lib/paraglide/messages.js";
  import { statusLabel } from "#lib/format.js";
  import type { FlowCard, FlowLaneMode } from "#lib/components/herd-flow.js";
  import { ageOf, flagLabel, flagTone } from "./labels";

  let {
    card,
    laneMode,
    now,
    dim = false,
    onopen,
  }: {
    card: FlowCard;
    laneMode: FlowLaneMode;
    now: number;
    /** Needs me is on and this card is not the operator's turn. */
    dim?: boolean;
    onopen: (card: FlowCard) => void;
  } = $props();

  const s = $derived(card.session);
  const age = $derived(card.since ? ageOf(card.since, now) : null);
  // Epic in repo lanes, repo in epic lanes (and with no lanes, where the repo is the useful bit).
  const showEpic = $derived(laneMode === "repo" && card.epic != null);
</script>

<button
  type="button"
  class={["card", { you: card.needsMe, dim, shelved: card.column === "shelved" }]}
  data-session={s.id}
  title={card.archived ? m.herdflow_shipped_archived() : undefined}
  onclick={() => onopen(card)}
>
  <span class="top">
    <span class="desig">{s.desig}</span>
    {#if s.agentProvider === "codex"}<span class="prov">{m.agent_provider_codex()}</span>{/if}
    {#if card.needsMe}<span class="you-pill">{m.herdflow_you()}</span>{/if}
    {#if card.status}
      <span
        class="dot"
        data-status={card.status}
        role="img"
        aria-label={statusLabel(card.status)}
        title={statusLabel(card.status)}
      ></span>
    {/if}
  </span>
  <span class="title">{s.name}</span>
  {#if card.flag}
    <span class="flag" data-tone={flagTone(card.flag)}>{flagLabel(card.flag)}</span>
  {/if}
  <span class="meta">
    {#if showEpic}
      <span class="mono">#{card.epic}</span>
    {:else if laneMode !== "repo"}
      <span class="mono">{card.repo}</span>
    {/if}
    {#if age}
      <span class={["age mono", { stale: age.stale }]} title={age.title}>{age.age}</span>
    {/if}
  </span>
</button>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    width: 100%;
    text-align: left;
    padding: 8px 9px;
    background: var(--color-panel-2);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
    transition: opacity 0.12s ease;
  }
  .card:hover {
    border-color: var(--color-line-bright);
    background: var(--color-hover);
  }
  .card:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .card.you {
    border-color: var(--color-amber);
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .card.shelved {
    opacity: 0.6;
    border-style: dashed;
  }
  /* after .shelved: Needs me dims a shelved card too (a shelved session is never my turn) */
  .card.dim {
    opacity: 0.35;
  }
  .top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .desig,
  .prov,
  .mono {
    font-family: var(--font-mono);
  }
  .desig {
    color: var(--color-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .prov {
    font-size: var(--fs-micro);
    color: var(--color-muted);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 0 3px;
  }
  .you-pill {
    font-size: var(--fs-micro);
    font-weight: 600;
    letter-spacing: 0.08em;
    color: var(--color-amber);
    border: 1px solid var(--color-amber);
    border-radius: var(--radius-chip);
    padding: 0 5px;
  }
  .dot {
    margin-left: auto;
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--status-idle);
  }
  .dot[data-status="running"] {
    background: var(--status-running);
  }
  .dot[data-status="blocked"] {
    background: var(--status-blocked);
  }
  .title {
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .flag {
    align-self: flex-start;
    font-size: var(--fs-micro);
    color: var(--color-muted);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 0 4px;
  }
  .flag[data-tone="alert"] {
    color: var(--color-red);
    border-color: var(--color-red);
  }
  .meta {
    display: flex;
    gap: 8px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    min-width: 0;
  }
  .meta .mono:first-child {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .age {
    margin-left: auto;
    white-space: nowrap;
  }
  .age.stale {
    color: var(--color-amber);
  }
</style>
