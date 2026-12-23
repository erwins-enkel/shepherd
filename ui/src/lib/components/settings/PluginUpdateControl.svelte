<script lang="ts" module>
  import type { PluginApplyOutcome } from "./PluginUpdateNote.svelte";

  /** A pending update, or the outcome of one just applied. `latest` is set while there is
   *  something to install; `behindCommits` when the update doesn't move the version. */
  export interface PluginUpdate {
    latest: string | null;
    behindCommits?: number;
    applying: boolean;
    outcome: PluginApplyOutcome | null;
  }
</script>

<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";

  let { update, onupdate }: { update: PluginUpdate | null; onupdate?: () => void } = $props();
</script>

{#if update?.latest}
  <span class="upd-badge">
    {update.behindCommits
      ? m.pluginupdate_state_commits({ count: update.behindCommits })
      : m.pluginupdate_state_update({ latest: update.latest })}
  </span>
  <button type="button" disabled={update.applying} onclick={() => onupdate?.()}>
    {update.applying ? m.pluginupdate_applying() : m.pluginupdate_apply()}
  </button>
{/if}

<style>
  .upd-badge {
    font-size: var(--fs-micro);
    color: var(--color-amber);
    flex: none;
  }
  button {
    border: 1px solid var(--color-amber);
    background: transparent;
    color: var(--color-amber);
    font: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    padding: 5px 9px;
    cursor: pointer;
    white-space: nowrap;
    flex: none;
  }
  button:hover:not(:disabled) {
    background: var(--color-hover);
  }
  button:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  @media (pointer: coarse) {
    button {
      min-height: 44px;
    }
  }
</style>
