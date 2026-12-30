<script lang="ts">
  import type { UpNextFilterStats } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import UpNextFilteredEmpty from "./UpNextFilteredEmpty.svelte";

  // Up Next with nothing to list: all done, or everything hidden by the default filter. Either
  // way it names the PRs the ungrouped sort leaves out, so hidden work never reads as done.
  let {
    hidden,
    hiddenBy,
    hiddenPrs,
    filteredRepo,
    onadjust,
    onbacklog,
  }: {
    /** Issues the default filter hides. */
    hidden: number;
    hiddenBy?: UpNextFilterStats["hiddenBy"];
    /** Waiting PRs the current sort hides. */
    hiddenPrs: number;
    filteredRepo: string | null;
    onadjust?: () => void;
    onbacklog?: () => void;
  } = $props();
</script>

{#if hidden > 0}
  <UpNextFilteredEmpty {hidden} {hiddenBy} {onadjust} {onbacklog} />
{:else}
  <div class="un-empty">
    <p class="un-muted">
      {#if filteredRepo}
        {m.upnext_repo_filter_empty({ repo: filteredRepo })}
      {:else}
        {m.upnext_empty()}
      {/if}
    </p>
    {#if onbacklog}
      <button type="button" class="un-backlog-link" onclick={() => onbacklog?.()}>
        {m.upnext_open_backlog()}
      </button>
    {/if}
  </div>
{/if}
{#if hiddenPrs > 0}
  <p class="un-muted">{m.upnext_flat_prs_hidden({ count: hiddenPrs })}</p>
{/if}

<style>
  .un-muted {
    margin: 0;
    padding: 14px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .un-empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding: 14px;
  }
  .un-empty .un-muted {
    padding: 0;
  }

  .un-backlog-link {
    background: none;
    border: 0;
    padding: 0;
    font: inherit;
    font-size: var(--fs-meta);
    color: var(--color-amber);
    cursor: pointer;
    text-decoration: underline;
  }
  .un-backlog-link:hover {
    color: var(--color-amber);
    text-decoration: none;
  }
  .un-backlog-link:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
</style>
