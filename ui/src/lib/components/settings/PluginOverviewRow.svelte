<script lang="ts">
  // One loaded plugin on the Plugins overview: how it is doing, and the way to its page.
  import { m } from "#lib/paraglide/messages.js";
  import type { PluginInfo } from "#lib/types.js";
  import { settingsView } from "#lib/plugin-ui/view.js";
  import HighlightText from "./HighlightText.svelte";
  import PluginUpdateControl, { type PluginUpdate } from "./PluginUpdateControl.svelte";
  import PluginUpdateNote, { type PluginCheckedNote } from "./PluginUpdateNote.svelte";
  import StateMark from "./StateMark.svelte";
  import { pluginState, stateLabel, statusText } from "./plugin-nav.js";

  let {
    plugin,
    removed,
    update,
    checked,
    query = "",
    onopen,
    onupdate,
  }: {
    plugin: PluginInfo;
    /** Its folder is gone: it runs until Shepherd restarts. */
    removed: boolean;
    update: PluginUpdate | null;
    checked: PluginCheckedNote | null;
    query?: string;
    onopen: () => void;
    onupdate: () => void;
  } = $props();

  const mark = $derived(pluginState(plugin));
  const line = $derived.by(() => {
    if (removed) return m.plugins_state_removed();
    if (mark === "error" || mark === "warn") return stateLabel(mark);
    const status = settingsView(plugin.ui)?.header?.status;
    if (status) return statusText(status);
    return mark ? stateLabel(mark) : "";
  });
</script>

<div class="prow">
  <div class="line">
    <button type="button" class="open" onclick={onopen}>
      <StateMark state={mark} />
      <span class="text">
        <span class="title">
          <span class="name"><HighlightText text={plugin.name} {query} /></span>
          <span class="ver">v{plugin.version}</span>
        </span>
        {#if line}<span class="status">{line}</span>{/if}
      </span>
      <span class="chev" aria-hidden="true">›</span>
    </button>
    <PluginUpdateControl {update} {onupdate} />
  </div>
  <PluginUpdateNote outcome={update?.outcome ?? null} {checked} />
</div>

<style>
  .prow {
    border-bottom: 1px solid var(--color-line);
    padding-bottom: 8px;
  }
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .open {
    flex: 1 1 240px;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    background: transparent;
    border: 0;
    padding: 8px 4px 0;
    color: var(--color-ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .open:hover .name,
  .open:hover .chev {
    color: var(--color-ink-bright);
  }
  .open:focus-visible {
    outline: 1px solid var(--color-amber);
    outline-offset: 1px;
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
  }
  .name {
    font-size: var(--fs-base);
    font-weight: 600;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ver {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    color: var(--color-muted);
    flex: none;
  }
  .status {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .chev {
    color: var(--color-muted);
  }
  @media (pointer: coarse) {
    .open {
      min-height: 44px;
    }
  }
</style>
