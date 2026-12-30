<script lang="ts">
  import { addEntireGitInclude, deleteEntireConnection, getEntireStatus } from "#lib/api.js";
  import { entireErrorText } from "#lib/entire-settings.js";
  import RestartShepherdDialog from "#lib/components/RestartShepherdDialog.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { entireRows, matchCount } from "#lib/settings-search.js";
  import type { EntireDisconnected, EntireError, EntireHost, EntireStatus } from "#lib/types.js";
  import EntireConnectForm from "./EntireConnectForm.svelte";
  import EntireSetupSteps from "./EntireSetupSteps.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";
  import "./settings-controls.css";

  // Settings › Workspace › Entire (#4763): the hosts in forges.json with their secret's expiry,
  // connect / replace / disconnect, the git config line and the restart that applies a change.
  // Folded for everyone who doesn't use Entire; a search hit or an expiring secret opens it. The
  // form is unmounted while the section is hidden, so a typed secret doesn't stay in memory.
  let { query = "", active = true }: { query?: string; active?: boolean } = $props();

  let status = $state<EntireStatus | null>(null);
  let loadError = $state<string | null>(null);
  let loading = $state(false);
  let toggled = $state<boolean | null>(null);
  /** Host whose secret is being replaced, "" for the connect form of a further host. */
  let editing = $state<string | null>(null);
  let confirming = $state<string | null>(null);
  let confirmInclude = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let leftovers = $state<EntireDisconnected["cleanup"] | null>(null);
  let restartOpen = $state(false);

  const attention = $derived(
    status?.hosts.some((h) => h.expiry === "soon" || h.expiry === "expired") ?? false,
  );
  const expanded = $derived(matchCount(entireRows(), query) > 0 || (toggled ?? attention));
  const includeCommand = $derived(
    status ? `git config --global --add include.path "${status.gitInclude.path}"` : "",
  );
  const removeCommand = $derived(
    status
      ? `git config --global --fixed-value --unset-all include.path "${status.gitInclude.path}"`
      : "",
  );

  $effect(() => {
    if (active && !status && !loading && loadError === null) void load();
  });

  async function load() {
    loading = true;
    try {
      const r = await getEntireStatus();
      loadError = "error" in r ? entireErrorText(r) : null;
      if (!("error" in r)) status = r;
    } catch {
      loadError = m.settings_entire_load_failed();
    } finally {
      loading = false;
    }
  }

  function adopt(next: EntireStatus) {
    status = next;
    error = null;
    leftovers = null;
  }

  function saved(next: EntireStatus) {
    adopt(next);
    editing = null;
  }

  /** Run one change and adopt its status; null when it failed or another one is running. */
  async function change<T extends EntireStatus>(work: () => Promise<T | EntireError>) {
    if (busy) return null;
    busy = true;
    error = null;
    try {
      const r = await work();
      if (!("error" in r)) {
        adopt(r);
        return r;
      }
      error = entireErrorText(r as EntireError);
    } catch {
      error = m.settings_entire_change_failed();
    } finally {
      busy = false;
    }
    return null;
  }

  async function disconnect(host: string) {
    const r = await change(() => deleteEntireConnection(host));
    confirming = null;
    if (r) editing = null;
    if (r && (r.cleanup.token === "failed" || r.cleanup.gitInclude === "failed"))
      leftovers = r.cleanup;
  }

  async function addInclude() {
    await change(addEntireGitInclude);
    confirmInclude = false;
  }

  function expiryText(h: EntireHost): string {
    if (!h.secretValid) return m.settings_entire_secret_broken();
    if (h.expiresAt === null || h.daysLeft === null) return m.settings_entire_expiry_unknown();
    const date = new Date(h.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" });
    if (h.expiry === "expired") return m.settings_entire_expired({ date });
    if (h.expiry === "soon") return m.settings_entire_expires_soon({ date, days: h.daysLeft });
    return m.settings_entire_expires({ date });
  }

  const tone = (h: EntireHost) =>
    !h.secretValid || h.expiry === "expired" ? "bad" : h.expiry === "soon" ? "warn" : "";
</script>

<SettingsGroup
  label={m.settings_entire_title()}
  count={entireRows().length}
  {expanded}
  ontoggle={() => (toggled = !expanded)}
>
  <div class="entire">
    <p class="hint">{m.settings_entire_intro()}</p>

    {#if loadError}
      <p class="hint bad" role="alert">{loadError}</p>
      <div class="btns">
        <button type="button" class="set-gbtn" disabled={loading} onclick={load}>
          {m.common_retry()}
        </button>
      </div>
    {:else if !status}
      <p class="hint">{m.common_loading()}</p>
    {:else}
      {#each status.hosts as h (h.host)}
        <div class="host">
          <div class="facts">
            <code>{h.host}</code>
            <span class={["hint", tone(h)]}>{expiryText(h)}</span>
          </div>
          {#if editing !== h.host}
            <div class="btns">
              {#if confirming === h.host}
                <button
                  type="button"
                  class="set-gbtn danger"
                  disabled={busy}
                  onclick={() => disconnect(h.host)}
                >
                  {m.settings_entire_disconnect_yes()}
                </button>
                <button type="button" class="set-gbtn" onclick={() => (confirming = null)}>
                  {m.common_cancel()}
                </button>
              {:else}
                <button type="button" class="set-gbtn" onclick={() => (editing = h.host)}>
                  {m.settings_entire_replace()}
                </button>
                <button type="button" class="set-gbtn" onclick={() => (confirming = h.host)}>
                  {m.settings_entire_disconnect()}
                </button>
              {/if}
            </div>
          {/if}
          {#if confirming === h.host}
            <p class="hint">{m.settings_entire_disconnect_note()}</p>
          {/if}
          {#if editing === h.host && active}
            <EntireSetupSteps accountId={h.accountId} />
            <EntireConnectForm
              fixedHost={h.host}
              onsaved={saved}
              oncancel={() => (editing = null)}
            />
          {/if}
        </div>
      {/each}

      {#if error}<p class="hint bad" role="alert">{error}</p>{/if}
      {#if leftovers}
        <div class="hint bad" role="alert">
          {#if leftovers.token === "failed"}<p>{m.settings_entire_left_token()}</p>{/if}
          {#if leftovers.gitInclude === "failed"}
            <p>{m.settings_entire_left_include()}</p>
            <code class="cmd">{removeCommand}</code>
          {/if}
        </div>
      {/if}

      {#if status.restartRequired}
        <div class="notice">
          <p class="hint warn">{m.settings_entire_restart_needed()}</p>
          <button type="button" class="set-run" onclick={() => (restartOpen = true)}>
            {m.settings_entire_restart()}
          </button>
        </div>
      {/if}

      {#if status.hosts.length > 0}
        <div class="notice">
          <span class="set-lbl">{m.settings_entire_git_title()}</span>
          {#if status.gitInclude.present}
            <p class="hint">{m.settings_entire_git_present()}</p>
          {:else}
            <p class="hint warn">
              {status.gitInclude.present === null
                ? m.settings_entire_git_unknown()
                : m.settings_entire_git_missing()}
            </p>
            <code class="cmd">{includeCommand}</code>
            <p class="hint">{m.settings_entire_git_effect()}</p>
            <div class="btns">
              {#if confirmInclude}
                <button type="button" class="set-gbtn" disabled={busy} onclick={addInclude}>
                  {m.settings_entire_git_add_yes()}
                </button>
                <button type="button" class="set-gbtn" onclick={() => (confirmInclude = false)}>
                  {m.common_cancel()}
                </button>
              {:else}
                <button type="button" class="set-gbtn" onclick={() => (confirmInclude = true)}>
                  {m.settings_entire_git_add()}
                </button>
              {/if}
            </div>
          {/if}
        </div>
      {/if}

      {#if active && (status.hosts.length === 0 || editing === "")}
        <EntireSetupSteps />
        <EntireConnectForm
          onsaved={saved}
          oncancel={editing === "" ? () => (editing = null) : undefined}
        />
      {:else if editing === null}
        <div class="btns">
          <button type="button" class="set-gbtn" onclick={() => (editing = "")}>
            {m.settings_entire_add_host()}
          </button>
        </div>
      {/if}
    {/if}
  </div>
</SettingsGroup>

{#if restartOpen}
  <RestartShepherdDialog shepherdOnly onclose={() => (restartOpen = false)} />
{/if}

<style>
  .entire,
  .host,
  .notice {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .entire {
    gap: 14px;
    padding: 10px 2px;
  }
  .host,
  .notice {
    padding: 8px 10px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: var(--color-inset);
  }
  .notice .set-run {
    align-self: flex-start;
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
  }
  code {
    font-family: var(--font-mono);
    font-size: var(--fs-base);
    color: var(--color-ink-bright);
    overflow-wrap: anywhere;
  }
  .cmd {
    font-size: var(--fs-meta);
    user-select: all;
  }
  .hint {
    margin: 0;
    font-size: var(--fs-meta);
    line-height: 1.5;
    color: var(--color-muted);
  }
  .hint p {
    margin: 0;
  }
  .warn {
    color: var(--color-amber);
  }
  .bad {
    color: var(--color-red);
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  @media (max-width: 768px) {
    .hint {
      font-size: var(--fs-base);
    }
  }
</style>
