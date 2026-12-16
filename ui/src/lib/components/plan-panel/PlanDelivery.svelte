<script lang="ts">
  import type { PlanGate } from "#lib/types.js";
  import { remotePlanContext } from "#lib/remote-plan.svelte.js";
  import { resolvePlanDelivery } from "#lib/api.js";
  import { m } from "#lib/paraglide/messages.js";

  let {
    sessionId,
    delivery,
  }: {
    sessionId: string;
    delivery: NonNullable<PlanGate["manualDelivery"] | PlanGate["decisionDelivery"]>;
  } = $props();

  const owner = remotePlanContext();
  let busy = $state(false);
  let feedback = $state("");
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      feedback = m.markdown_code_copied();
    } catch {
      feedback = m.clipboard_copy_failed();
    }
  }

  async function resolve(action: "confirm" | "retry") {
    if (busy) return;
    busy = true;
    feedback = "";
    try {
      await resolvePlanDelivery(sessionId, delivery.id, action, owner);
      feedback = m.plan_delivery_recorded();
    } catch {
      feedback = m.plan_delivery_update_failed();
    } finally {
      busy = false;
    }
  }
</script>

<section class="manual-delivery">
  <h3>{"text" in delivery ? m.plan_delivery_manual() : m.plan_delivery_uncertain()}</h3>
  <p>{m.plan_delivery_thread()} <code>{delivery.threadId}</code></p>
  {#if "text" in delivery}
    <p>{m.plan_delivery_manual_help()}</p>
    <pre>{delivery.text}</pre>
  {:else}
    <p>{m.plan_delivery_check_help()}</p>
  {/if}
  <div class="actions">
    {#if "text" in delivery}
      <button class="gbtn" type="button" onclick={() => "text" in delivery && copy(delivery.text)}>
        {m.plan_delivery_copy()}
      </button>
    {/if}
    <button class="gbtn" type="button" disabled={busy} onclick={() => resolve("confirm")}>
      {m.plan_delivery_confirm()}
    </button>
    {#if !("text" in delivery)}
      <button class="gbtn" type="button" disabled={busy} onclick={() => resolve("retry")}>
        {m.plan_delivery_retry()}
      </button>
    {/if}
  </div>
  {#if feedback}<p role="status">{feedback}</p>{/if}
</section>

<style>
  .manual-delivery {
    display: grid;
    justify-items: start;
    gap: 8px;
    min-width: 0;
  }
  h3,
  p,
  pre {
    margin: 0;
  }
  p {
    color: var(--color-muted);
  }
  pre,
  code {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  pre {
    box-sizing: border-box;
    max-width: 100%;
    max-height: 16rem;
    overflow: auto;
    padding: 8px;
    background: var(--color-inset);
    white-space: pre-wrap;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
