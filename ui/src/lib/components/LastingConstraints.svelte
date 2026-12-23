<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { lastingConstraints } from "#lib/lasting-constraints.svelte.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { m } from "#lib/paraglide/messages.js";

  // The session's lasting steers (#4590): kept by the server and handed back to a Claude session
  // after a compaction. Hidden while there are none; each can be removed.
  let { sessionId }: { sessionId: string } = $props();

  $effect(() => {
    void lastingConstraints.load(sessionId);
  });

  const rows = $derived(lastingConstraints.forSession(sessionId));
  let open = $state(false);
  const listId = $derived(`lasting-list-${sessionId}`);

  async function remove(id: string) {
    try {
      await lastingConstraints.remove(sessionId, id);
    } catch {
      toasts.info(m.lasting_constraints_remove_failed());
    }
  }
</script>

{#if rows.length}
  <section class="lasting" {@attach fromAction(coachTarget, () => "lasting-steers")}>
    <button
      type="button"
      class="head"
      onclick={() => (open = !open)}
      aria-expanded={open}
      aria-controls={listId}
    >
      <span class="glyph" aria-hidden="true">{open ? "▾" : "▴"}</span>
      <span class="title">{m.lasting_constraints_title()}</span>
      <span class="count">{rows.length}</span>
    </button>
    <ul id={listId} hidden={!open}>
      {#each rows as c (c.id)}
        <li>
          <span class="text">{c.text}</span>
          <button
            type="button"
            class="remove"
            aria-label={m.lasting_constraints_remove_aria()}
            title={m.lasting_constraints_remove_aria()}
            onclick={() => remove(c.id)}
          >
            ×
          </button>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .lasting {
    flex-shrink: 0;
    max-height: 40%;
    overflow-y: auto;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-line);
    font-size: var(--fs-base);
    line-height: 1.5;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .glyph {
    flex: none;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    line-height: 1.4;
    padding: 1px 5px;
  }
  .head:hover .glyph,
  .head:focus-visible .glyph {
    color: var(--color-ink-bright);
    border-color: var(--color-ink);
  }
  .title {
    color: var(--color-ink-bright);
    font-size: var(--fs-meta);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .count {
    color: var(--color-faint);
    font-size: var(--fs-meta);
    font-variant-numeric: tabular-nums;
  }
  ul {
    list-style: none;
    margin: 4px 0 0;
    padding: 0;
  }
  li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 2px 0;
    color: var(--color-ink);
  }
  .text {
    flex: 1;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .remove {
    flex: none;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: none;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    line-height: 1;
    padding: 2px 6px;
    cursor: pointer;
  }
  .remove:hover,
  .remove:focus-visible {
    color: var(--color-red);
    border-color: var(--color-red);
  }
  @media (pointer: coarse), (max-width: 600px) {
    .head,
    .remove {
      min-height: var(--mobile-actionbar-hit);
    }
  }
</style>
