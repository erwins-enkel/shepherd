<script lang="ts">
  import { onMount } from "svelte";
  import { getStatsImport } from "#lib/api.js";
  import { m } from "#lib/paraglide/messages.js";
  import { offerText } from "#lib/stats-import.js";
  import type { StatsImportSnapshot } from "#lib/types.js";
  import SettingRow from "../settings/SettingRow.svelte";
  import "../settings/settings-controls.css";
  import StatsImportDialog from "./StatsImportDialog.svelte";

  // The all-year way to recover older daily stats, in Settings → Workspace. It shows only while
  // there is something to offer, a run in flight, or a check that failed. The Wrapped prompt's
  // dismissal doesn't reach it. Left out of the settings search, which lists fixed rows only.
  let snap = $state.raw<StatsImportSnapshot | null>(null);
  let error = $state<string | null>(null);
  let open = $state(false);

  async function check() {
    try {
      snap = await getStatsImport();
      error = null;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  onMount(check);

  const text = $derived.by(() => {
    if (error !== null) return m.statsimport_check_failed({ reason: error });
    if (snap?.running) return m.statsimport_row_running();
    return snap?.offer ? offerText(snap.offer) : null;
  });
</script>

{#if text !== null}
  <SettingRow title={m.statsimport_title()} description={text}>
    {#snippet control()}
      {#if error !== null}
        <button type="button" class="set-gbtn" onclick={check}>{m.common_retry()}</button>
      {:else}
        <button type="button" class="set-gbtn" onclick={() => (open = true)}>
          {snap?.running ? m.statsimport_show_progress() : m.statsimport_open()}
        </button>
      {/if}
    {/snippet}
  </SettingRow>
{/if}
{#if open}
  <StatsImportDialog
    onclose={() => {
      open = false;
      void check();
    }}
  />
{/if}
