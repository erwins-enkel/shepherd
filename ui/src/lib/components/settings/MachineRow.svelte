<script lang="ts">
  import {
    ApiError,
    checkRemoteInstance,
    getCodexUpdate,
    removeRemoteInstance,
    renameRemoteInstance,
  } from "#lib/api.js";
  import type { CodexUpdateStatus, RemoteInstance } from "#lib/types.js";
  import {
    machineHint,
    machineStateLabel,
    machineStateTone,
    platformLabel,
  } from "#lib/machines.js";
  import { formatAgo } from "#lib/format.js";
  import MachineCapabilities from "./MachineCapabilities.svelte";
  import MachineHeavySlot from "./MachineHeavySlot.svelte";
  import LazyMount from "#lib/components/page/LazyMount.svelte";
  import { loadCodexUpdateModal } from "#lib/components/page/codex-update-loader.js";
  import InfoTip from "#lib/components/InfoTip.svelte";
  import { settingsSourceExplanation } from "#lib/tooltips/explanations.js";
  import { m } from "#lib/paraglide/messages.js";

  // One connected machine (#2759): who it is, whether this Shepherd can reach it right now, and —
  // when it can't — what to do about it. Identity and projects survive a failed check as "last
  // seen" values, so a flapping network does not blank the row. Its chips (#3056) say what it means
  // here: its sessions in the herd, whether it takes tasks, and whether it mirrors this one back.
  // It can be this Shepherd's settings source (#3967): its steers and repo emojis used live here.
  let {
    machine,
    now,
    sessionCount,
    mirrorsBack,
    isSource = false,
    onsource,
    onchange,
    onremove,
  }: {
    machine: RemoteInstance;
    /** When the parent last loaded the list; ages are measured against it. */
    now: number;
    /** Its sessions in this Shepherd's herd. */
    sessionCount: number;
    /** It mirrors this Shepherd too, confirmed by this Shepherd's own check of its ID. */
    mirrorsBack: boolean;
    /** This Shepherd uses its steers and repo emojis (#3967). */
    isSource?: boolean;
    /** Make it the settings source (its id) or stop (`null`); rejects on failure. */
    onsource?: (instanceId: string | null) => Promise<void>;
    onchange: (instance: RemoteInstance) => void;
    onremove: (instanceId: string) => void;
  } = $props();

  let busy = $state(false);
  let checking = $state(false);
  let editing = $state(false);
  let confirming = $state(false);
  let labelDraft = $state("");
  let error = $state("");
  let codexStatus = $state<CodexUpdateStatus | null>(null);
  let codexNotice = $state("");

  const tone = $derived(machineStateTone(machine));
  const sessions = $derived(
    sessionCount === 0
      ? m.settings_machines_sessions_none()
      : sessionCount === 1
        ? m.settings_machines_sessions_one()
        : m.settings_machines_sessions({ count: sessionCount }),
  );
  const hint = $derived(machineHint(machine.status, machine.reason));
  const seen = $derived.by(() => {
    if (machine.status === "checking") return "";
    if (machine.status === "connected" && machine.checkedAt !== null)
      return m.settings_machines_checked({ ago: formatAgo(now - machine.checkedAt) });
    if (machine.lastSeenAt !== null)
      return m.settings_machines_last_seen({ ago: formatAgo(now - machine.lastSeenAt) });
    return m.settings_machines_never_seen();
  });

  /** Run one row action; any failure shows `failure` and leaves the row as it was. */
  async function act(failure: string | ((e: unknown) => string), fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await fn();
    } catch (e) {
      error = typeof failure === "string" ? failure : failure(e);
    } finally {
      busy = false;
    }
  }

  /** An access token can't pick the source: only the signed-in operator (403). */
  const sourceFailure = (e: unknown) =>
    e instanceof ApiError && e.status === 403
      ? m.settings_machines_source_operator_only()
      : m.settings_machines_source_failed();

  /** Not the source and not connected: nothing to read its steers from yet. */
  const sourceOffline = $derived(!isSource && machine.status !== "connected");

  const toggleSource = () =>
    act(sourceFailure, async () => {
      await onsource?.(isSource ? null : machine.instanceId);
    });

  async function check() {
    checking = true;
    await act(m.settings_machines_check_failed(), async () =>
      onchange(await checkRemoteInstance(machine.instanceId)),
    );
    checking = false;
  }

  function checkCodex() {
    codexNotice = "";
    return act(m.settings_machines_codex_check_failed(), async () => {
      const status = await getCodexUpdate(machine.instanceId);
      if (status.updateAvailable) codexStatus = status;
      else if (status.current && status.latest && !status.error)
        codexNotice = m.settings_machines_codex_current({ version: status.current });
      else codexNotice = m.settings_machines_codex_check_failed();
    });
  }

  function closeCodexUpdate() {
    codexStatus = null;
  }

  function startEdit() {
    labelDraft = machine.label ?? "";
    editing = true;
  }

  const saveLabel = (e: SubmitEvent) => {
    e.preventDefault();
    return act(m.settings_machines_label_failed(), async () => {
      onchange(await renameRemoteInstance(machine.instanceId, labelDraft.trim() || null));
      editing = false;
    });
  };

  const remove = () =>
    act(m.settings_machines_remove_failed(), async () => {
      await removeRemoteInstance(machine.instanceId);
      onremove(machine.instanceId);
    });
</script>

<li class="mch-row" data-machine={machine.instanceId}>
  <div class="mch-main">
    <span class="mch-title">
      <span class="mch-name">{machine.name}</span>
      <span class="mch-badge mch-{tone}" data-status={machine.status}>
        {machineStateLabel(machine)}
      </span>
      {#if machine.info && !machine.released}
        <span class="mch-badge" data-released="false">{m.settings_machines_not_released()}</span>
      {/if}
    </span>
    <span class="mch-meta mch-mono">{machine.url}</span>
    {#if machine.info}
      <span class="mch-meta">
        {machine.info.version} · {platformLabel(machine.info.platform)} · {machine.info.arch} ·
        <span class="mch-mono" title={machine.instanceId}>{machine.instanceId.slice(0, 8)}</span>
      </span>
    {/if}
    {#if machine.info && !machine.released}
      <p class="mch-hint">
        {m.settings_machines_not_released_hint({ platform: platformLabel(machine.info.platform) })}
      </p>
    {/if}
    {#if hint}<p class={["mch-hint", { "mch-err": tone === "bad" }]}>{hint}</p>{/if}
    <ul class="mch-chips">
      <li class="mch-chip">{sessions}</li>
      {#if machine.status === "connected" && machine.released}
        <li class="mch-chip">{m.settings_machines_takes_tasks()}</li>
      {/if}
      <li class={["mch-chip", { "mch-off": !mirrorsBack }]} data-mirrors-back={mirrorsBack}>
        {mirrorsBack ? m.settings_machines_mirrors_back() : m.settings_machines_mirrors_back_not()}
      </li>
      {#if isSource}
        <li class="mch-chip mch-source" data-settings-source>
          {m.settings_machines_source_chip()}
        </li>
      {/if}
    </ul>
    {#if machine.info}<MachineCapabilities report={machine.capabilities} />{/if}
    {#if machine.info}<MachineHeavySlot slot={machine.heavySlot} {now} />{/if}
    <span class="mch-meta">
      {seen}{#if machine.tokenHint}{seen ? " · " : ""}<span class="mch-mono">
          {m.settings_machines_token({ hint: machine.tokenHint })}
        </span>{/if}
    </span>
    {#if machine.projects}
      <details class="mch-projects">
        <summary>{m.settings_machines_projects({ count: machine.projects.length })}</summary>
        {#if machine.projects.length === 0}
          <p class="mch-hint">{m.settings_machines_projects_none()}</p>
        {:else}
          <ul>
            {#each machine.projects as slug (slug)}<li>{slug}</li>{/each}
          </ul>
        {/if}
      </details>
    {/if}
    {#if editing}
      <form class="mch-form" onsubmit={saveLabel}>
        <label class="mch-fld">
          <span class="mch-lbl">
            {m.settings_machines_label_aria({ name: machine.reportedName })}
          </span>
          <input
            class="pui-input"
            type="text"
            bind:value={labelDraft}
            maxlength="64"
            disabled={busy}
            placeholder={machine.reportedName}
          />
        </label>
        <button type="submit" class="set-gbtn mch-primary" disabled={busy}>
          {m.common_save()}
        </button>
        <button type="button" class="set-gbtn" disabled={busy} onclick={() => (editing = false)}>
          {m.common_cancel()}
        </button>
      </form>
      <p class="mch-hint">{m.settings_machines_label_hint()}</p>
    {/if}
    {#if confirming}<p class="mch-hint">{m.settings_machines_remove_hint()}</p>{/if}
    {#if error}<p class="mch-hint mch-err" role="alert">{error}</p>{/if}
    {#if codexNotice}<p class="mch-hint" role="status">{codexNotice}</p>{/if}
  </div>
  <div class="mch-actions">
    {#if confirming}
      <button type="button" class="set-gbtn danger" disabled={busy} onclick={remove}>
        {m.settings_machines_remove_yes()}
      </button>
      <button type="button" class="set-gbtn" disabled={busy} onclick={() => (confirming = false)}>
        {m.common_cancel()}
      </button>
    {:else}
      <button type="button" class="set-gbtn" disabled={busy} onclick={check}>
        {checking ? m.settings_machines_status_checking() : m.settings_machines_check()}
      </button>
      {#if machine.status === "connected"}
        <button type="button" class="set-gbtn" disabled={busy} onclick={checkCodex}>
          {m.settings_machines_codex_check()}
        </button>
      {/if}
      <button type="button" class="set-gbtn" disabled={busy || editing} onclick={startEdit}>
        {m.settings_machines_rename()}
      </button>
      {#if onsource}
        <span class="mch-source-act">
          <!-- Use only while connected: picking needs its current steers; Stop always works. -->
          <button
            type="button"
            class="set-gbtn"
            disabled={busy || sourceOffline}
            title={sourceOffline ? m.settings_machines_source_use_offline() : undefined}
            onclick={toggleSource}
          >
            {isSource ? m.settings_machines_source_stop() : m.settings_machines_source_use()}
          </button>
          <InfoTip
            text={settingsSourceExplanation()}
            label={m.settings_machines_source_info({ name: machine.name })}
          />
        </span>
      {/if}
      <button
        type="button"
        class="set-gbtn"
        disabled={busy}
        onclick={() => (confirming = true)}
        aria-label={m.settings_machines_remove_aria({ name: machine.name })}
      >
        {m.settings_machines_remove()}
      </button>
    {/if}
  </div>
  {#if codexStatus}
    {const update = $derived(codexStatus)}
    <LazyMount
      load={loadCodexUpdateModal}
      onerror={() => {
        closeCodexUpdate();
        error = m.settings_machines_codex_check_failed();
      }}
    >
      {#snippet children(CodexUpdateModal)}
        <CodexUpdateModal {update} {machine} onclose={closeCodexUpdate} />
      {/snippet}
    </LazyMount>
  {/if}
</li>
