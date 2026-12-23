<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { dialog } from "#lib/a11yDialog.js";
  import { m } from "#lib/paraglide/messages.js";
  import { CONFIRM_ARM_MS, isMergeTakeover, type MergeTrainItem } from "./merge-confirm";

  let {
    repoLabel,
    items,
    handpicked,
    otherRepoCount,
    onclose,
    onconfirm,
  }: {
    /** Short repo name (basename) for the desc line. */
    repoLabel: string;
    /** PRs the train will work through — `#<number> <title>` per row, each carrying the repo's
     *  configured responsibility when it is not the operator's (#2299). */
    items: MergeTrainItem[];
    /** false = ready-group path (genuinely flagged ready); true = backlog hand-pick. */
    handpicked: boolean;
    /** Ready PRs in OTHER repos excluded from this train (>0 only on the ready path). */
    otherRepoCount: number;
    onclose: () => void;
    /** Launch the merge train. */
    onconfirm: () => void;
  } = $props();

  // A merge train lands other people's PRs too. It stays a deliberate automation the operator
  // switched on — nothing server-side gates it — but it must not hide WHOSE PRs it will carry.
  const foreign = $derived(items.filter((it) => isMergeTakeover(it.mergeGate ?? {})));
  const takeover = $derived(foreign.length > 0);

  // Same arm delay as the single-merge confirmation, for the same reason: the click that opened
  // this must not be able to answer it.
  let armed = $state(false);
  $effect(() => {
    const t = setTimeout(() => (armed = true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  });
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
    aria-label={m.mergetrain_confirm_title()}
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <div class="chead">
      <span class="micro">{m.mergetrain_confirm_title()}</span>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </div>

    <p class="desc">
      {#if handpicked}
        {m.mergetrain_confirm_desc_picked({ count: items.length, repo: repoLabel })}
      {:else}
        {m.mergetrain_confirm_desc_ready({ count: items.length, repo: repoLabel })}
      {/if}
    </p>

    <div class="rows">
      {#each items as it (it.number)}
        <div class="row">
          <span class="num">#{it.number}</span>
          <span class="nm">{it.title}</span>
          {#if it.mergeGate?.handoffWho}
            <span class="who">@{it.mergeGate.handoffWho}</span>
          {/if}
        </div>
      {/each}
    </div>

    {#if takeover}
      <p class="warn">{m.mergetrain_confirm_handoff({ count: foreign.length })}</p>
    {/if}

    {#if otherRepoCount > 0}
      <p class="warn">{m.mergetrain_confirm_other_repos({ count: otherRepoCount })}</p>
    {/if}

    <div class="actions">
      <button type="button" class="ghost" onclick={onclose}>{m.common_cancel()}</button>
      <button type="button" class="run" disabled={!armed} onclick={onconfirm}>
        {takeover ? m.mergetrain_confirm_action_takeover() : m.mergetrain_confirm_action()}
      </button>
    </div>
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
    width: min(440px, 92vw);
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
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
  .desc {
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.4;
  }
  .rows {
    border: 1px solid var(--color-line);
    background: var(--color-inset);
    border-radius: 2px;
    display: flex;
    flex-direction: column;
    max-height: 200px;
    overflow-y: auto;
  }
  .row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .row:last-child {
    border-bottom: 0;
  }
  .num {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    color: var(--color-blue);
  }
  .nm {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who {
    margin-left: auto;
    flex-shrink: 0;
    color: var(--color-amber);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
  }
  .run:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .warn {
    margin: 0;
    color: var(--color-amber);
    font-size: var(--fs-meta);
    line-height: 1.4;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
  .ghost,
  .run {
    border: 1px solid var(--color-line-bright);
    background: transparent;
    color: var(--color-ink);
    padding: 9px 14px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
  }
  .run {
    border-color: var(--color-amber);
    color: var(--color-amber);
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
