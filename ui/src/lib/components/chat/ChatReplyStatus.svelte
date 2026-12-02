<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";

  let {
    terminalDraft,
    composerLocked,
    failedAny,
    sendError,
    queued,
    showKeys,
    onterminal,
    onresolve,
  }: {
    terminalDraft: boolean;
    composerLocked: boolean;
    failedAny: boolean;
    sendError: string | null;
    queued: boolean;
    showKeys: boolean;
    onterminal: () => void;
    onresolve: () => void;
  } = $props();
</script>

{#if terminalDraft}
  <div class="ac-notice" role="alert">
    <p>{m.assistant_chat_terminal_draft_pending()}</p>
    <button type="button" class="gbtn" onclick={onterminal}>
      {m.assistant_chat_open_terminal()}
    </button>
    <button type="button" class="gbtn" onclick={onresolve}>
      {m.assistant_chat_terminal_draft_resolved()}
    </button>
  </div>
{:else if composerLocked}
  <p class="ac-hint">{m.assistant_chat_answer_question()}</p>
{:else if failedAny}
  <p class="ac-error" role="alert">{m.assistant_chat_attachment_failed()}</p>
{:else if sendError}
  <p class="ac-error" role="alert">{sendError}</p>
{:else if queued}
  <p class="ac-hint" role="status">{m.assistant_chat_send_queued()}</p>
{:else if showKeys}
  <p class="ac-hint">{m.assistant_chat_keys()}</p>
{/if}

<style>
  .ac-hint,
  .ac-error {
    margin: 0;
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
  }
  .ac-hint {
    color: var(--color-muted);
  }
  .ac-error {
    color: var(--color-red);
  }
</style>
