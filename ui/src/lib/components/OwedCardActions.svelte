<script lang="ts">
  import { onDestroy } from "svelte";
  import type { PostMergeSteps } from "#lib/types.js";
  import { owedSessionState, type OwedActions } from "#lib/post-merge-steps.svelte.js";
  import { m } from "#lib/paraglide/messages.js";

  // What an Owed card can do next, by where its session is: live, archived, or gone.
  let {
    rec,
    actions,
    touchTarget = false,
  }: {
    rec: PostMergeSteps;
    actions: OwedActions;
    /** 44px targets: the phone layout, or a coarse pointer on a wide one. */
    touchTarget?: boolean;
  } = $props();

  const where = $derived(owedSessionState(rec, actions.liveIds));
  let busy = $state(false);

  // Handing off starts an agent on operational work: first click arms, second confirms, like the
  // card's Dismiss.
  const ARM_MS = 4000;
  let armed = $state(false);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(armTimer));

  async function run(action: (rec: PostMergeSteps) => Promise<void>) {
    busy = true;
    try {
      await action(rec);
    } finally {
      busy = false;
    }
  }

  function clickHandOff() {
    clearTimeout(armTimer);
    if (armed) {
      armed = false;
      void run(actions.handOff);
      return;
    }
    armed = true;
    armTimer = setTimeout(() => (armed = false), ARM_MS);
  }
</script>

<div class={["ow-actions", { touch: touchTarget }]}>
  {#if where === "gone"}
    <button type="button" class="gbtn" disabled={busy} onclick={() => run(actions.newTask)}>
      {m.owed_new_task()}
    </button>
  {:else}
    {#if where === "live"}
      <button type="button" class="gbtn" onclick={() => actions.openSession(rec.sessionId)}>
        {m.ctxmenu_open_session()}
      </button>
    {:else}
      <button type="button" class="gbtn" disabled={busy} onclick={() => run(actions.openInDone)}>
        {m.owed_open_done()}
      </button>
    {/if}
    <button
      type="button"
      class={["gbtn", { armed }]}
      disabled={busy}
      title={where === "archived" ? m.owed_handoff_title_archived() : m.owed_handoff_title()}
      onclick={clickHandOff}
    >
      {#if busy}{m.owed_handoff_busy()}{:else if armed}{m.owed_handoff_confirm()}{:else}{m.owed_handoff()}{/if}
    </button>
  {/if}
</div>

<style>
  .ow-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 10px;
  }
  /* Canonical .gbtn recipe (/design-system), armed wash as on Bring back. */
  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-family: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 2px 8px;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s;
  }
  .touch .gbtn {
    min-height: 44px;
    padding: 0 12px;
  }
  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .gbtn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .gbtn.armed {
    border-color: var(--color-red);
    color: var(--color-red);
    background: color-mix(in srgb, var(--color-red) 14%, var(--color-panel));
  }
</style>
