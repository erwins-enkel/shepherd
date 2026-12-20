<script lang="ts">
  // Readiness → repo-defined agent config (#4596): the same list the clone/fork review shows,
  // re-scanned whenever the panel opens or the repo changes.
  import { getRepoAgentConfig } from "#lib/api.js";
  import type { RepoAgentConfig } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import RepoAgentConfigList from "./RepoAgentConfigList.svelte";

  let { repoPath }: { repoPath: string } = $props();

  let data = $state.raw<RepoAgentConfig | null>(null);
  let loading = $state(true);
  let loadError = $state(false);

  // Reload on repo change; drop a stale response that lands after a switch.
  $effect(() => {
    const rp = repoPath;
    loading = true;
    loadError = false;
    data = null;
    getRepoAgentConfig(rp)
      .then((r) => {
        if (rp !== repoPath) return;
        data = r;
        loading = false;
      })
      .catch(() => {
        if (rp !== repoPath) return;
        loadError = true;
        loading = false;
      });
  });
</script>

<div class="section">
  <div class="section-head">{m.repoagentcfg_heading()}</div>
  {#if loading}
    <div class="note">{m.common_loading()}</div>
  {:else if loadError || !data}
    <div class="note error">{m.repoagentcfg_scan_error()}</div>
  {:else if data.files.length === 0}
    <div class="note">{m.repoagentcfg_none()}</div>
  {:else}
    <RepoAgentConfigList config={data} />
  {/if}
</div>

<style>
  .section {
    padding: 12px 0;
  }
  .section-head {
    font-size: var(--fs-micro);
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--color-muted);
    margin-bottom: 8px;
  }
  .note {
    font-size: var(--fs-meta);
    color: var(--color-faint);
  }
  .note.error {
    color: var(--color-red);
  }
</style>
