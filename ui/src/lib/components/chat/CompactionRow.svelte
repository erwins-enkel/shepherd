<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { m } from "#lib/paraglide/messages.js";

  // The summary Claude Code logs when it compacts the conversation (often thousands of words):
  // a labelled marker and the summary's first lines, the rest behind a toggle.
  let {
    time = null,
    onopen,
    children,
  }: {
    time?: string | null;
    /** The row is about to grow: the thread must not follow its end past the summary's start. */
    onopen?: () => void;
    /** The rendered summary. */
    children: Snippet;
  } = $props();

  const bodyId = $props.id();
  let row = $state<HTMLElement>();
  let open = $state(false);
  // Markdown renders lazily, so both heights are bound rather than read once.
  let fullHeight = $state(0);
  let shownHeight = $state(0);
  const clipped = $derived(!open && fullHeight > shownHeight + 1);

  function expand() {
    onopen?.();
    open = true;
  }
  async function toggle() {
    if (!open) return expand();
    open = false;
    await tick();
    row?.scrollIntoView({ block: "nearest" });
  }
</script>

<div class="cr" bind:this={row}>
  <p class="cr-mark">
    <span>{m.session_chat_compacted()}</span>
    {#if time}<time>{time}</time>{/if}
  </p>
  <!-- Tabbing to a link in the clipped part opens the row, so focus is never out of sight. -->
  <div
    id={bodyId}
    class={["cr-body", { "cr-closed": !open, "cr-clipped": clipped }]}
    bind:clientHeight={shownHeight}
    onfocusin={() => clipped && expand()}
  >
    <div bind:offsetHeight={fullHeight}>{@render children()}</div>
  </div>
  {#if open || clipped}
    <button type="button" class="gbtn" aria-expanded={open} aria-controls={bodyId} onclick={toggle}>
      {open ? m.session_chat_show_less() : m.session_chat_show_more()}
    </button>
  {/if}
</div>

<style>
  .cr {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  /* Same marker as a Shepherd steer (NoteRow): neither side of the conversation wrote it. */
  .cr-mark {
    align-self: stretch;
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    line-height: 1.45;
    text-transform: uppercase;
  }
  .cr-mark::before,
  .cr-mark::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--color-line);
  }
  .cr-mark::before {
    margin-right: 6px;
  }
  .cr-mark::after {
    margin-left: 6px;
  }
  .cr-mark time {
    color: var(--color-muted);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.04em;
  }
  /* Positioned, so the clip also holds the Markdown's absolutely placed sr-only labels: outside it
     they would stretch the thread's scroll area by the summary's full height. */
  .cr-body {
    position: relative;
    align-self: stretch;
    min-width: 0;
    font-size: var(--fs-base);
    line-height: 1.65;
  }
  /* Three lines of body text. */
  .cr-closed {
    max-height: calc(3 * 1.65em);
    overflow: clip;
  }
  .cr-clipped {
    -webkit-mask-image: linear-gradient(to bottom, #000 40%, transparent);
    mask-image: linear-gradient(to bottom, #000 40%, transparent);
  }
</style>
