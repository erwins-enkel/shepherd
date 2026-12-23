<script lang="ts">
  import type { Snippet } from "svelte";
  import type { PendingAsk, RawAnswer } from "#lib/types.js";
  import { askToQuestionForm } from "#lib/askForm.js";
  import { m } from "#lib/paraglide/messages.js";
  import QuestionFormBlock from "../blocks/QuestionFormBlock.svelte";

  let {
    sessionId,
    ask,
    rechecking,
    fixed,
    answerText,
    answerWarning,
    onanswer,
    onterminal,
    notices,
  }: {
    sessionId: string;
    ask: PendingAsk | null;
    rechecking: boolean;
    fixed: boolean;
    answerText: string | null;
    answerWarning: boolean;
    onanswer: (answers: RawAnswer[]) => Promise<boolean | void>;
    onterminal: () => void;
    notices?: Snippet;
  } = $props();
</script>

{#if ask}
  {#key `${sessionId}:${ask.toolUseId}`}
    <div class={["ac-question", { "ac-fixed-question": fixed }]}>
      {#if rechecking}<p class="ac-hint">{m.assistant_chat_question_recheck()}</p>{/if}
      <QuestionFormBlock block={askToQuestionForm(ask)} {onanswer} />
    </div>
  {/key}
{/if}
{@render notices?.()}
{#if answerText}
  <div class="ac-notice" role={answerWarning ? "alert" : "status"}>
    <p>{answerText}</p>
    {#if answerWarning}
      <button type="button" class="gbtn primary" onclick={onterminal}>
        {m.assistant_chat_open_terminal()}
      </button>
    {/if}
  </div>
{/if}

<style>
  .ac-question {
    padding: 12px;
    border: 1px solid var(--wash-assistant-edge);
    border-radius: var(--radius-chip);
    overflow-wrap: anywhere;
  }
  .ac-fixed-question {
    max-height: min(40dvh, 20rem);
    flex-shrink: 0;
    overflow-y: auto;
  }
  .ac-hint {
    margin: 0;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
</style>
