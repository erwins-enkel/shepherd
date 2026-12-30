<script lang="ts">
  import { untrack } from "svelte";
  import { putEntireConnection, testEntireConnection } from "#lib/api.js";
  import {
    ENTIRE_DEFAULT_DAYS,
    ENTIRE_MAX_DAYS,
    entireErrorText,
    entireExpiry,
    repoFindings,
  } from "#lib/entire-settings.js";
  import { m } from "#lib/paraglide/messages.js";
  import { noAutofill } from "#lib/plugin-ui/autofill.js";
  import type { EntireStatus, EntireTestResult } from "#lib/types.js";
  import "./settings-controls.css";

  // Connect an Entire host or replace its secret (#4763): Test logs in and lists the repos, Save
  // stores (the server tests again). The secret lives only in this component and goes with it.
  let {
    fixedHost = null,
    onsaved,
    oncancel,
  }: {
    /** Set when replacing: the host can't change then. */
    fixedHost?: string | null;
    onsaved: (status: EntireStatus) => void;
    oncancel?: () => void;
  } = $props();

  const uid = $props.id();
  const hostGuard = noAutofill();
  const secretGuard = noAutofill();

  let host = $state(untrack(() => fixedHost ?? ""));
  let secret = $state("");
  let days = $state<number | null>(ENTIRE_DEFAULT_DAYS);
  let busy = $state<"test" | "save" | null>(null);
  let tested = $state<EntireTestResult | null>(null);
  let error = $state<string | null>(null);

  const findings = $derived(tested ? repoFindings(tested.repos, host) : null);
  const expiresAt = $derived(tested ? entireExpiry(tested.secretCreatedAt, days) : null);
  const ready = $derived(host.trim() !== "" && secret.trim() !== "" && busy === null);

  /** What was tested is no longer what is typed. */
  function edited() {
    tested = null;
    error = null;
  }

  async function test(e: SubmitEvent) {
    e.preventDefault();
    if (!ready) return;
    busy = "test";
    edited();
    try {
      const r = await testEntireConnection({ host: host.trim(), secret: secret.trim() });
      if ("error" in r) error = entireErrorText(r);
      else tested = r;
    } catch {
      error = m.settings_entire_change_failed();
    } finally {
      busy = null;
    }
  }

  async function save() {
    if (!ready || !tested || expiresAt === null || days === null) return;
    busy = "save";
    error = null;
    try {
      const r = await putEntireConnection({
        host: host.trim(),
        secret: secret.trim(),
        validDays: days,
      });
      if ("error" in r) error = entireErrorText(r);
      else {
        secret = "";
        onsaved(r);
      }
    } catch {
      error = m.settings_entire_change_failed();
    } finally {
      busy = null;
    }
  }
</script>

<form class="entry" onsubmit={test}>
  <label class="field" for="{uid}-host">
    <span class="set-lbl">{m.settings_entire_host_label()}</span>
    <input
      {...hostGuard}
      id="{uid}-host"
      class="set-txt mono"
      type="text"
      autocomplete="off"
      autocapitalize="none"
      spellcheck="false"
      placeholder="aws-eu-central-1.entire.io"
      disabled={fixedHost !== null || busy !== null}
      bind:value={host}
      oninput={edited}
    />
  </label>
  {#if fixedHost === null}<p class="hint">{m.settings_entire_host_hint()}</p>{/if}
  <label class="field" for="{uid}-secret">
    <span class="set-lbl">{m.settings_entire_secret_label()}</span>
    <input
      {...secretGuard}
      id="{uid}-secret"
      class="set-txt"
      type="password"
      autocomplete="new-password"
      spellcheck="false"
      placeholder="ent_svc_…"
      disabled={busy !== null}
      bind:value={secret}
      oninput={edited}
    />
  </label>
  <label class="field" for="{uid}-days">
    <span class="set-lbl">{m.settings_entire_days_label()}</span>
    <input
      id="{uid}-days"
      class="set-num"
      type="number"
      min="1"
      max={ENTIRE_MAX_DAYS}
      step="1"
      disabled={busy !== null}
      bind:value={days}
    />
  </label>
  <p class="hint">{m.settings_entire_days_hint()}</p>

  {#if tested && findings}
    <div class="result" role="status">
      {#if findings.kind === "none"}
        <p class="hint warn">{m.settings_entire_repos_none()}</p>
      {:else}
        <p class="hint">{m.settings_entire_repos_found()}</p>
        <ul>
          {#each tested.repos as r (r.slug)}
            <li>
              <code>{r.slug}</code>
              <span class="hint">{r.permission ?? "—"}{r.host ? ` · ${r.host}` : ""}</span>
            </li>
          {/each}
        </ul>
        {#if tested.truncated}<p class="hint">{m.settings_entire_repos_more()}</p>{/if}
      {/if}
      {#if findings.kind === "elsewhere"}
        <p class="hint warn">{m.settings_entire_repos_elsewhere({ host: host.trim() })}</p>
        {#if fixedHost === null}
          <div class="btns">
            {#each findings.hosts as other (other)}
              <button type="button" class="set-gbtn" onclick={() => (host = other)}>
                {m.settings_entire_use_host({ host: other })}
              </button>
            {/each}
          </div>
        {/if}
      {:else if findings.kind === "readonly"}
        <p class="hint warn">
          {m.settings_entire_repos_readonly({ repos: findings.slugs.join(", ") })}
        </p>
      {/if}
      {#if expiresAt !== null}
        <p class="hint">
          {m.settings_entire_expires({
            date: new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" }),
          })}
        </p>
      {:else}
        <p class="hint bad" role="alert">{m.settings_entire_err_validity()}</p>
      {/if}
    </div>
  {/if}
  {#if error}<p class="hint bad" role="alert">{error}</p>{/if}

  <div class="btns">
    <button type="submit" class={tested ? "set-gbtn" : "set-run"} disabled={!ready}>
      {busy === "test" ? m.settings_entire_testing() : m.settings_entire_test()}
    </button>
    {#if tested}
      <button type="button" class="set-run" disabled={!ready || expiresAt === null} onclick={save}>
        {busy === "save" ? m.settings_saving() : m.common_save()}
      </button>
    {/if}
    {#if oncancel}
      <button type="button" class="set-gbtn" disabled={busy !== null} onclick={oncancel}>
        {m.common_cancel()}
      </button>
    {/if}
  </div>
</form>

<style>
  .entry,
  .result {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .result {
    padding: 8px 10px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .mono,
  code {
    font-family: var(--font-mono);
  }
  code {
    color: var(--color-ink-bright);
    overflow-wrap: anywhere;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 12em;
    overflow-y: auto;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 10px;
    align-items: baseline;
  }
  .hint {
    margin: 0;
    font-size: var(--fs-meta);
    line-height: 1.5;
    color: var(--color-muted);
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
    align-items: center;
  }
  @media (max-width: 768px) {
    .hint {
      font-size: var(--fs-base);
    }
  }
</style>
