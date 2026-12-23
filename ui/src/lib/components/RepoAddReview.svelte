<script lang="ts">
  import { fromAction } from "svelte/attachments";
  // After a clone/fork (#4596): before the repo's first session, show what it configures for
  // agents. A repo that defines nothing continues straight on; a failed scan shows an error but
  // never blocks the add. Closing the dialog continues too — the repo is already added.
  import { onMount } from "svelte";
  import { dialog } from "#lib/a11yDialog.js";
  import { m } from "#lib/paraglide/messages.js";
  import type { RepoAgentConfig } from "#lib/types.js";
  import RepoAgentConfigList from "./RepoAgentConfigList.svelte";
  import { loadAddReview, type AddReview } from "./repo-agent-config-view";

  let {
    repoPath,
    oncontinue,
    fetchConfig,
  }: {
    repoPath: string;
    oncontinue: () => void;
    /** Test seam; defaults to the real API call. */
    fetchConfig?: (path: string) => Promise<RepoAgentConfig>;
  } = $props();

  let review = $state<AddReview | null>(null);
  let done = false;

  function finish() {
    if (done) return;
    done = true;
    oncontinue();
  }

  onMount(async () => {
    const r = await loadAddReview(repoPath, fetchConfig);
    if (r === null) finish();
    else review = r;
  });
</script>

{#if review}
  <div
    class="overlay"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) finish();
    }}
  >
    <div
      class="card bracket"
      role="dialog"
      aria-modal="true"
      aria-label={m.repoagentcfg_review_title()}
      {@attach fromAction(dialog, () => ({ onclose: finish }))}
    >
      <div class="chead">
        <span class="micro">{m.repoagentcfg_review_title()}</span>
        <button type="button" class="x" onclick={finish} aria-label={m.common_close()}>✕</button>
      </div>
      <div class="body">
        {#if review.kind === "config"}
          <RepoAgentConfigList config={review.config} />
        {:else}
          <p class="err" role="alert">{m.repoagentcfg_load_error()}</p>
        {/if}
      </div>
      <button class="run" type="button" onclick={finish}>{m.repoagentcfg_continue()}</button>
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    /* Same higher-modal tier as CloneRepo/ForkRepo, which it follows (above the Backlog overlay). */
    z-index: 30;
  }
  .card {
    position: relative;
    width: min(560px, 92vw);
    max-height: 86vh;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .bracket::before,
  .bracket::after {
    content: "";
    position: absolute;
    width: 10px;
    height: 10px;
    border: 1px solid var(--color-line-bright);
  }
  .bracket::before {
    top: -1px;
    left: -1px;
    border-right: 0;
    border-bottom: 0;
  }
  .bracket::after {
    bottom: -1px;
    right: -1px;
    border-left: 0;
    border-top: 0;
  }
  .chead {
    display: flex;
    align-items: center;
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
  }
  .body {
    overflow-y: auto;
    min-height: 0;
  }
  .err {
    margin: 0;
    font-size: var(--fs-meta);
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

  @media (max-width: 768px) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
    }
    .card {
      width: 100%;
      max-height: none;
      height: 100dvh;
      padding-top: calc(16px + env(safe-area-inset-top));
      padding-right: calc(16px + env(safe-area-inset-right));
      padding-bottom: calc(16px + env(safe-area-inset-bottom));
      padding-left: calc(16px + env(safe-area-inset-left));
      border: 0;
    }
    .x,
    .run {
      min-height: 44px;
    }
  }
</style>
