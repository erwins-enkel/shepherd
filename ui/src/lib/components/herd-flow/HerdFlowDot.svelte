<script lang="ts">
  // One session as a dot (a collapsed lane, a Continuity station): status colour, an amber ring
  // when it is the operator's turn. A button that opens the session, named by its designation and
  // station.
  import { m } from "#lib/paraglide/messages.js";
  import type { FlowCard } from "#lib/components/herd-flow.js";
  import { stageLabel } from "./labels";

  let {
    card,
    dim = false,
    onopen,
  }: { card: FlowCard; dim?: boolean; onopen: (card: FlowCard) => void } = $props();

  const label = $derived(
    m.herdflow_dot_label({ desig: card.session.desig, stage: stageLabel(card.column) }),
  );
</script>

<button
  type="button"
  class={["dot", { you: card.needsMe, dim }]}
  data-status={card.status ?? "archived"}
  data-session={card.session.id}
  aria-label={label}
  title={`${label} · ${card.session.name}`}
  onclick={() => onopen(card)}
></button>

<style>
  .dot {
    flex: none;
    width: 12px;
    height: 12px;
    padding: 0;
    border-radius: 50%;
    border: 0;
    background: var(--status-idle);
    cursor: pointer;
    transition: opacity 0.12s ease;
  }
  .dot[data-status="running"] {
    background: var(--status-running);
  }
  .dot[data-status="blocked"] {
    background: var(--status-blocked);
  }
  .dot[data-status="archived"] {
    background: color-mix(in srgb, var(--color-green) 55%, var(--color-panel));
  }
  .dot.you {
    outline: 2px solid var(--color-amber);
    outline-offset: 2px;
  }
  .dot.dim {
    opacity: 0.3;
  }
  .dot:focus-visible {
    outline: 2px solid var(--color-ink-bright);
    outline-offset: 2px;
  }
</style>
