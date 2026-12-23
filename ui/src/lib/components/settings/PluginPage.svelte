<script lang="ts">
  // One plugin's page: a fixed header (name, switch, status), the settings it publishes, and
  // its technical details last. The settings stay mounted while another page is shown, so an
  // unsaved edit survives; everything else renders only while the page is `active`.
  import { firstSafeHttpUrl } from "#lib/url.js";
  import { m } from "#lib/paraglide/messages.js";
  import { invokePluginRoute } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import type { PluginInfo } from "#lib/types.js";
  import PluginUIRoot from "#lib/plugin-ui/PluginUIRoot.svelte";
  import { routeFailureText } from "#lib/plugin-ui/route-failure.js";
  import { settingsView } from "#lib/plugin-ui/view.js";
  import PluginUpdateControl, { type PluginUpdate } from "./PluginUpdateControl.svelte";
  import PluginUpdateNote, { type PluginCheckedNote } from "./PluginUpdateNote.svelte";
  import SettingToggle from "./SettingToggle.svelte";
  import { statusText } from "./plugin-nav.js";

  let {
    plugin,
    active = true,
    folder,
    removed = false,
    busy = false,
    onuninstall,
    update = null,
    onupdate,
    checked = null,
  }: {
    plugin: PluginInfo;
    active?: boolean;
    /** Directory name for uninstall; null when unknown or bundled (no uninstall shown). */
    folder: string | null;
    /** Its folder is gone: it runs until Shepherd restarts, so its settings are pointless. */
    removed?: boolean;
    busy?: boolean;
    onuninstall: (folder: string, name: string) => void;
    update?: PluginUpdate | null;
    onupdate?: () => void;
    /** What the last update check concluded when there is nothing to install. */
    checked?: PluginCheckedNote | null;
  } = $props();

  // Slate is 3.0:1 on the panel, so it stays on the mark and the word is muted.
  const HEALTH: Record<PluginInfo["health"], { color: string; label: () => string }> = {
    ok: { color: "var(--color-muted)", label: m.plugins_health_ok },
    "timed-out": { color: "var(--status-warn)", label: m.plugins_health_timed_out },
    errored: { color: "var(--color-red)", label: m.plugins_health_errored },
  };
  const STATUS_COLOR: Record<string, string> = {
    warn: "var(--status-warn)",
    error: "var(--color-red)",
  };

  const view = $derived(settingsView(plugin.ui));
  const header = $derived(removed ? undefined : view?.header);
  const status = $derived(header?.status);
  const linked = $derived(firstSafeHttpUrl(plugin.repository) !== null);

  let switching = $state(false);

  // No optimistic flip: the plugin republishes before it answers, so the switch always shows
  // what is stored, and a refused flip has nothing to undo.
  async function flip() {
    const toggle = header?.toggle;
    if (!toggle || switching) return;
    switching = true;
    try {
      await invokePluginRoute(plugin.id, "POST", toggle.route.path, {
        [toggle.param]: !toggle.value,
      });
    } catch (e) {
      toasts.info(routeFailureText(e), { alert: true, key: `plugin-switch:${plugin.id}` });
    } finally {
      switching = false;
    }
  }

  function pretty(value: unknown): string {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
</script>

{#snippet head()}
  <header>
    <div class="line">
      <h3>{plugin.name}</h3>
      <span class="ver">v{plugin.version}</span>
      {#if plugin.health !== "ok" || !header}
        <span class="health" style:color={HEALTH[plugin.health].color}>
          {HEALTH[plugin.health].label()}
        </span>
      {/if}
      <span class="spacer"></span>
      <PluginUpdateControl {update} {onupdate} />
      {#if header?.toggle}
        <SettingToggle
          label={plugin.name}
          checked={header.toggle.value}
          disabled={switching}
          onchange={flip}
        />
      {/if}
    </div>
    {#if status || header?.action}
      <div class="line">
        {#if status}
          <span class="status" style:color={STATUS_COLOR[status.tone ?? ""]}>
            {statusText(status)}
          </span>
        {/if}
        <span class="spacer"></span>
        {#if header?.action}
          <PluginUIRoot
            pluginId={plugin.id}
            node={{ type: "action-button", props: header.action }}
          />
        {/if}
      </div>
    {/if}
  </header>
{/snippet}

{#snippet notes()}
  {#if removed}<p class="muted">{m.plugins_page_removed()}</p>{/if}
  {#if header?.description}<p class="desc">{header.description}</p>{/if}
  <PluginUpdateNote outcome={update?.outcome ?? null} {checked} />
  {#if plugin.lastError}
    <p class="err">{m.plugins_last_error()}: {plugin.lastError}</p>
  {/if}
{/snippet}

{#snippet details()}
  <details>
    <summary>{m.plugins_details()}</summary>
    <div class="dbody">
      {#if linked || folder}
        <div class="line">
          {#if linked}
            <a
              class="plugin-repo-link"
              href={firstSafeHttpUrl(plugin.repository) ?? undefined}
              target="_blank"
              rel="external noreferrer noopener"
            >
              <span aria-hidden="true">↗</span>
              <span>{m.plugins_repo()}</span>
            </a>
          {/if}
          <span class="spacer"></span>
          {#if folder}
            {const f = $derived(folder)}
            <button
              type="button"
              class="del"
              disabled={busy}
              onclick={() => onuninstall(f, plugin.name)}
            >
              {m.plugins_uninstall()}
            </button>
          {/if}
        </div>
      {/if}
      {#if plugin.status != null}
        <p class="muted">{m.plugins_raw_json()}</p>
        <pre>{pretty(plugin.status)}</pre>
      {:else}
        <p class="muted">{m.plugins_no_status()}</p>
      {/if}
    </div>
  </details>
{/snippet}

<section
  class="page"
  id={`settings-plugin-page-${plugin.id}`}
  aria-label={plugin.name}
  tabindex="-1"
  hidden={!active}
>
  {#if active}{@render head()}{@render notes()}{/if}
  {#if !removed}
    {#if view}
      {#if view.title && view.title !== plugin.name}<h4>{view.title}</h4>{/if}
      <PluginUIRoot pluginId={plugin.id} node={view.root} />
    {:else}
      <p class="muted">{m.plugins_page_no_settings()}</p>
    {/if}
  {/if}
  {#if active}{@render details()}{/if}
</section>

<style>
  /* Focused by script when opened from the overview; not a control, so no ring. */
  .page:focus {
    outline: none;
  }
  .page:not([hidden]) {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  /* Covers the pane body's top padding, so nothing scrolls through above it. */
  header {
    position: sticky;
    top: -6px;
    z-index: 2;
    margin-top: -6px;
    padding: 12px 0 8px;
    background: var(--color-panel);
    border-bottom: 1px solid var(--color-line);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* A control scrolled into view (keyboard focus) must not land under the sticky header. */
  :global(.pbody:has([id^="settings-plugin-page-"] > header)) {
    scroll-padding-top: 100px;
  }
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .spacer {
    flex: 1;
  }
  h3 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--color-ink-bright);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  h4 {
    margin: 4px 0 0;
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink);
  }
  .ver {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .health {
    font-size: var(--fs-meta);
  }
  .status {
    font-size: var(--fs-meta);
    color: var(--color-muted);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
    font-size: var(--fs-meta);
    line-height: 1.5;
  }
  .desc {
    max-width: 68ch;
    color: var(--color-ink);
  }
  .muted {
    color: var(--color-muted);
  }
  .err {
    color: var(--color-red);
    overflow-wrap: anywhere;
  }
  details {
    margin-top: 14px;
    border-top: 1px solid var(--color-line);
  }
  summary {
    padding: 10px 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
    cursor: pointer;
  }
  summary:hover {
    color: var(--color-ink);
  }
  summary:focus-visible {
    outline: 1px solid var(--color-amber);
    outline-offset: -1px;
  }
  .dbody {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  pre {
    margin: 0;
    padding: 6px 8px;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    font-size: var(--fs-micro);
    color: var(--color-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .del {
    border: 1px solid var(--color-line-bright);
    background: transparent;
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    padding: 5px 9px;
    cursor: pointer;
  }
  .del:hover:not(:disabled) {
    border-color: var(--color-red);
    color: var(--color-red);
  }
  .del:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .del:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  @media (pointer: coarse) {
    .del,
    summary {
      min-height: 44px;
    }
    header :global(.stoggle) {
      min-height: 44px;
    }
  }
</style>
