<script lang="ts">
  import type { RemotePlan } from "#lib/remote-plan.svelte.js";
  import type { Session } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { canOfferPlanReview } from "./plan-gate-badge";
  import PlanGateBar from "./PlanGateBar.svelte";
  import PlanReviewButton from "./git-rail/PlanReviewButton.svelte";
  import BuildQueuePanel from "./BuildQueuePanel.svelte";

  let {
    session,
    current,
    ready,
    stalled,
    ended,
    compact,
    retryPlan,
    ambiguousPlan,
  }: {
    session: Session;
    current?: RemotePlan;
    ready?: RemotePlan;
    stalled: boolean;
    ended: boolean;
    compact: boolean;
    retryPlan?: () => void;
    ambiguousPlan: boolean;
  } = $props();
  const gate = $derived(ready?.gates.map[session.id]);
  const reviewing = $derived(ready?.gates.isReviewing(session.id) ?? false);
</script>

{#if ambiguousPlan || current?.invalid || current?.planState === "failed" || current?.queueFailed}
  <div class="plan-row" role="alert">
    {#if ambiguousPlan || current?.invalid === "owner"}{m.remote_plan_changed()}
    {:else if current?.invalid === "unavailable"}{m.remote_plan_unconfirmed()}
    {:else}
      {#if current?.planState === "failed"}{m.remote_plan_failed()}{/if}
      {#if current?.queueFailed}{m.remote_queue_failed()}{/if}
    {/if}
    {#if retryPlan && !ambiguousPlan}<button class="gbtn" type="button" onclick={retryPlan}>
        {m.common_retry()}
      </button>{/if}
  </div>
{:else if current?.planState === "loading" && session.planPhase}
  <div class="plan-row" role="status">{m.planpanel_draft_loading()}</div>
{/if}
{#key ready}
  {#if ready}
    {#if canOfferPlanReview(session, gate)}
      <div class="plan-row">
        <PlanReviewButton sessionId={session.id} planPhase={session.planPhase} />
      </div>
    {/if}
    <PlanGateBar {session} />
    {#if ready.queue}
      <BuildQueuePanel
        sessionId={session.id}
        enabled={ready.queueEnabled}
        queue={ready.queue}
        sessionStatus={session.status}
        planPhase={session.planPhase}
        planReview={reviewing ? "reviewing" : stalled ? "stalled" : gate ? "available" : null}
        terminalEnded={ended}
        phone={compact}
        onbootstrap={ready.acceptQueue}
      />
    {/if}
  {/if}
{/key}

<style>
  .plan-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 12px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }

  button {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: inherit;
    padding: 2px 8px;
    cursor: pointer;
  }
</style>
