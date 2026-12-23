<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { DiagnosticCheck } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";

  // #4313: Accept / Revoke for one diagnostics row. Renders nothing without a handler (onboarding)
  // or for an ok/optional row — only a real problem can be accepted. Display-only on the server.
  let {
    check,
    onaccept,
  }: {
    check: DiagnosticCheck;
    /** Parent-owned: accept (true) or revoke (false); surfaces its own failure toast and rethrows. */
    onaccept?: (checkId: string, accepted: boolean) => Promise<void>;
  } = $props();

  let busy = $state(false);

  const shown = $derived(!!onaccept && (check.state === "warning" || check.state === "error"));

  async function toggle() {
    busy = true;
    try {
      await onaccept?.(check.id, !check.accepted);
    } catch {
      // Parent surfaces the failure toast; we only clear busy so the row is retryable.
    } finally {
      busy = false;
    }
  }

  const acceptTip: TooltipExplanation = {
    title: m.diagnostics_accept_tip_title(),
    summary: m.diagnostics_accept_tip_summary(),
    sections: [
      { label: m.diagnostics_accept_tip_effect_label(), text: m.diagnostics_accept_tip_effect() },
      { label: m.diagnostics_accept_tip_return_label(), text: m.diagnostics_accept_tip_return() },
      { label: m.diagnostics_accept_tip_undo_label(), text: m.diagnostics_accept_tip_undo() },
    ],
  };
</script>

<!-- Mirrors the DiagnoseRows row-button recipe (`fix-wrap` + `fix`). -->
{#if shown}
  <div class="fix-wrap">
    {#if check.accepted}
      <button type="button" class="fix micro" disabled={busy} onclick={toggle}>
        {m.diagnostics_unaccept()}
      </button>
    {:else}
      <button
        type="button"
        class="fix micro"
        disabled={busy}
        onclick={toggle}
        {@attach fromAction(statusTip, () => ({
          text: acceptTip,
          pinOnClick: false,
          stopClickPropagation: false,
        }))}
      >
        {m.diagnostics_accept()}
      </button>
    {/if}
  </div>
{/if}

<style>
  .fix-wrap {
    margin: 2px 0 0 22px;
  }
  .fix {
    background: none;
    border: 1px solid var(--color-line-bright);
    border-radius: 6px;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    padding: 4px 10px;
    cursor: pointer;
  }
  .fix:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .fix:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
