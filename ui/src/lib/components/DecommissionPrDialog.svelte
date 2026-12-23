<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { dialog } from "#lib/a11yDialog.js";
  import { prMergeAvailable } from "#lib/components/pr-badge.js";
  import MergeHandoffNotice from "#lib/components/MergeHandoffNotice.svelte";
  import { isMergeTakeover } from "#lib/components/merge-confirm.js";
  import { m } from "#lib/paraglide/messages.js";
  import type { GitState } from "#lib/types.js";

  let {
    name,
    git,
    onselect,
    onclose,
  }: {
    name: string;
    git: GitState;
    onselect: (choice: "keep" | "close" | "merge") => void;
    onclose: () => void;
  } = $props();

  const title = $derived(m.decommission_pr_title({ number: git.number ?? "?" }));
  // This dialog IS the merge's confirmation (#2299) — it is already modal, already an explicit
  // choice, so it states the responsibility here rather than stacking a second dialog on top.
  const takeover = $derived(isMergeTakeover(git.mergeGate ?? {}));
</script>

<div
  class="overlay"
  role="presentation"
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
>
  <div
    class="card"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <div class="header">
      <span class="eyebrow">{title}</span>
    </div>

    <p>{m.decommission_pr_desc({ name })}</p>

    {#if prMergeAvailable(git)}
      <MergeHandoffNotice
        handoff={git.mergeGate?.handoff}
        handoffWho={git.mergeGate?.handoffWho}
        reviewBlockBy={git.mergeGate?.reviewBlockBy}
        compact
      />
    {/if}

    <div class="actions">
      <button type="button" class="action primary" onclick={() => onselect("keep")}>
        {m.decommission_pr_keep()}
      </button>
      {#if prMergeAvailable(git)}
        <button type="button" class={["action", { takeover }]} onclick={() => onselect("merge")}>
          {takeover ? m.decommission_pr_merge_takeover() : m.decommission_pr_merge()}
        </button>
      {/if}
      <button type="button" class="action danger" onclick={() => onselect("close")}>
        {m.decommission_pr_close()}
      </button>
      <button type="button" class="action cancel" onclick={onclose}>{m.common_cancel()}</button>
    </div>
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--color-scrim);
  }
  .card {
    width: min(480px, 92vw);
    padding: 18px;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
  }
  .header {
    display: flex;
    align-items: center;
  }
  .eyebrow {
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
  }
  p {
    margin: 12px 0 16px;
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.5;
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .action {
    min-height: 42px;
    padding: 8px 12px;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    background: transparent;
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-align: left;
    text-transform: uppercase;
    cursor: pointer;
  }
  .action:hover,
  .action:focus-visible,
  .action.primary {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .action:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .action.danger {
    border-color: var(--color-red);
    color: var(--color-red);
  }
  /* Taking over someone else's merge: amber, like every other consequential-but-permitted
     action. Not the red danger treatment — it is allowed, it just must be deliberate. */
  .action.takeover {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .action.cancel {
    border-color: transparent;
    color: var(--color-muted);
    text-align: center;
  }
  @media (max-width: 768px) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
    }
    .card {
      width: 100%;
      min-height: 100dvh;
      /* clear the status bar / Dynamic Island in a standalone PWA (#3795) */
      padding-top: calc(18px + env(safe-area-inset-top));
      /* clear the home indicator / landscape notch in a standalone PWA (#3798) */
      padding-right: calc(18px + env(safe-area-inset-right));
      padding-bottom: calc(18px + env(safe-area-inset-bottom));
      padding-left: calc(18px + env(safe-area-inset-left));
      border: 0;
      overflow-y: auto;
    }
    .action {
      min-height: 44px;
    }
  }
</style>
