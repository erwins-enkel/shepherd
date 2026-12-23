<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { Session } from "#lib/types.js";
  import { retryHalted } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { m } from "#lib/paraglide/messages.js";

  let { sessions, onclose }: { sessions: Session[]; onclose: () => void } = $props();

  let selected = new SvelteSet<string>();
  let sending = $state(false);
  let result = $state<string | null>(null);
  let failed = $state(false);
  // Two-stage arm/fire — same pattern as BroadcastDialog and decommission/merge.
  let armed = $state(false);
  let armTimer: ReturnType<typeof setTimeout> | undefined;

  // Preselect all usage-halted sessions ONCE on mount. A reactive $effect would re-run on
  // every sessions update (e.g. a session:halt WS event) and silently re-add a row the
  // operator just unchecked, defeating manual deselection — so seed once via onMount.
  onMount(() => {
    for (const s of sessions) {
      if (s.haltReason === "usage_limit") selected.add(s.id);
    }
  });

  const allSelected = $derived(sessions.length > 0 && selected.size === sessions.length);
  const canFire = $derived(selected.size > 0 && !sending);

  function disarm() {
    clearTimeout(armTimer);
    armed = false;
  }

  function toggle(id: string) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    disarm();
  }

  function toggleAll() {
    if (allSelected) {
      selected.clear();
    } else {
      for (const s of sessions) selected.add(s.id);
    }
    disarm();
  }

  async function fire() {
    if (!canFire) return;
    if (!armed) {
      armed = true;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => (armed = false), 3000);
      return;
    }
    clearTimeout(armTimer);
    armed = false;
    sending = true;
    result = null;
    failed = false;
    try {
      const r = await retryHalted([...selected], m.retry_continue_steer());
      toasts.info(m.toast_retry_done({ resumed: r.resumed, steered: r.steered, total: r.total }));
      onclose();
    } catch {
      result = m.retry_failed();
      failed = true;
      sending = false;
    }
  }
</script>

<div
  class="overlay"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class="card"
    role="dialog"
    aria-modal="true"
    aria-label={m.retry_title()}
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <div class="chead">
      <span class="micro">{m.retry_title()}</span>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </div>

    <div class="row-head">
      <span class="micro">{m.broadcast_targets()}</span>
      <button type="button" class="link" onclick={toggleAll}>
        {allSelected ? m.broadcast_clear_all() : m.broadcast_select_all()}
      </button>
    </div>
    <div class="targets">
      {#if sessions.length === 0}
        <div class="placeholder">{m.retry_empty()}</div>
      {:else}
        {#each sessions as s (s.id)}
          <label class="target">
            <input type="checkbox" checked={selected.has(s.id)} onchange={() => toggle(s.id)} />
            <span class="nm">{s.name}</span>
            {#if s.haltReason === "usage_limit"}
              <span class="badge halted">{m.retry_halted_badge()}</span>
            {/if}
          </label>
        {/each}
      {/if}
    </div>

    {#if result}
      <div class={["result", { failed }]}>
        <span>{result}</span>
      </div>
    {/if}

    <button class={["run", { armed }]} type="button" disabled={!canFire} onclick={fire}>
      {#if sending}
        {m.broadcast_sending()}
      {:else if armed}
        {m.retry_arm({ count: selected.size })}
      {:else}
        {m.retry_confirm({ count: selected.size })}
      {/if}
    </button>
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
  }
  .card {
    width: min(460px, 92vw);
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .chead {
    display: flex;
    align-items: center;
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .row-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .link {
    background: transparent;
    border: 0;
    color: var(--color-amber);
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-meta);
  }
  .targets {
    border: 1px solid var(--color-line);
    background: var(--color-inset);
    border-radius: 2px;
    max-height: 200px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .target {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    cursor: pointer;
  }
  .target:last-child {
    border-bottom: 0;
  }
  .nm {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge.halted {
    flex-shrink: 0;
    background: var(--color-inset);
    border: 1px solid var(--color-amber);
    border-radius: 2px;
    color: var(--color-amber);
    font-size: var(--fs-meta);
    letter-spacing: 0.06em;
    padding: 1px 5px;
    text-transform: uppercase;
  }
  .placeholder {
    padding: 14px 12px;
    color: var(--color-faint);
    font-size: var(--fs-meta);
  }
  .result {
    color: var(--color-amber);
    font-size: var(--fs-meta);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .result.failed {
    color: var(--color-red);
  }
  .run {
    margin-top: 4px;
    border: 1px solid var(--color-amber);
    color: var(--color-amber);
    background: transparent;
    padding: 9px 14px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
  }
  .run:disabled {
    opacity: 0.6;
    cursor: not-allowed;
    color: var(--color-faint);
    border-color: var(--color-line);
    box-shadow: none;
  }
  .run.armed:not(:disabled) {
    box-shadow: inset 0 0 22px -10px var(--color-amber);
    background: var(--color-hover);
  }
  @media (max-width: 768px) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
    }
    .card {
      width: 100%;
      height: 100dvh;
      /* clear the status bar / Dynamic Island in a standalone PWA (#3795) */
      padding-top: calc(16px + env(safe-area-inset-top));
      /* clear the home indicator / landscape notch in a standalone PWA (#3798) */
      padding-right: calc(16px + env(safe-area-inset-right));
      padding-bottom: calc(16px + env(safe-area-inset-bottom));
      padding-left: calc(16px + env(safe-area-inset-left));
      border: 0;
      overflow-y: auto;
    }
  }
</style>
