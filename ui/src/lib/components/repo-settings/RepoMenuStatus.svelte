<script lang="ts">
  import { repoMenuStatus, trackRepoMenuStatus } from "./repo-menu-status.svelte";

  // A repo's short status under "Repo settings …" in the repo tab's context menu (#3445): level ·
  // CLI · merge mode, then one line per hint the window shows on top (see repo-menu-status).
  let {
    repoPath,
    noPrCiPayload = false,
  }: {
    repoPath: string;
    /** The backlog payload's no-PR-CI hold, read until the repo's config has loaded. */
    noPrCiPayload?: boolean;
  } = $props();

  trackRepoMenuStatus(() => repoPath);
  const status = $derived(repoMenuStatus(repoPath, noPrCiPayload));
  const line = $derived(status.line);
  const hints = $derived(status.hints);
</script>

{#if line || hints.length > 0}
  <span class="rms" data-repo-menu-status>
    {#if line}<span class="rms-line">{line}</span>{/if}
    {#each hints as hint (hint)}
      <span class="rms-hint"><span aria-hidden="true">⚠</span> {hint}</span>
    {/each}
  </span>
{/if}

<style>
  .rms {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .rms-line {
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }
  .rms-hint {
    color: var(--status-warn);
    font-size: var(--fs-micro);
  }
</style>
