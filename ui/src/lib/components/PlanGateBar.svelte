<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { remotePlanContext } from "#lib/remote-plan.svelte.js";
  const remotePlan = remotePlanContext();
  const planGates = remotePlan?.gates ?? localGates;

  import type { Session } from "#lib/types.js";
  import { planGates as localGates } from "#lib/reviews.svelte.js";
  import { planGateStalledNow } from "./plan-gate-badge";
  import PlanPanel from "./PlanPanel.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import {
    dismissQuota,
    isPlanReviewError,
    planReviewStarted,
    replySession,
    resumeQuota,
    reviewPlan,
  } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { clock } from "#lib/now.svelte.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";

  // The stopped plan gate, stated once where the operator already looks: what happened, the
  // actions, and what each one leads to. It replaces hunting through the header badge's menu and
  // the plan dialog for the same three calls.
  let { session }: { session: Session } = $props();

  /** Findings listed inline before the rest is left to the plan dialog. */
  const FINDINGS_SHOWN = 3;

  const gate = $derived(planGates.map[session.id]);
  const reviewing = $derived(planGates.isReviewing(session.id));
  const stalled = $derived(planGateStalledNow(session, gate, reviewing, clock.current));
  // A re-review started from here keeps the bar up, so it reports progress instead of vanishing.
  const reviewingAtCap = $derived(
    reviewing &&
      session.planPhase === "planning" &&
      gate?.decision === "changes_requested" &&
      gate.round >= gate.cap,
  );
  const findings = $derived(gate?.findings ?? []);
  const shownFindings = $derived(findings.slice(0, FINDINGS_SHOWN));
  const hiddenFindings = $derived(findings.length - shownFindings.length);

  let planOpen = $state(false);
  let busy = $state<"resume" | "review" | "dismiss" | "send" | null>(null);
  let editing = $state(false);
  let draft = $state("");
  const draftId = $derived(`pgb-draft-${session.id}`);

  function repairDraft(): string {
    const text =
      findings.length > 0
        ? findings.map((f, i) => `${i + 1}. ${f}`).join("\n")
        : gate?.body?.trim() || m.plangate_repair_no_findings();
    return m.plangate_repair_steer({ findings: text });
  }

  function failed(text: string) {
    toasts.info(text, { alert: true, key: `plan-gate-bar:${session.id}` });
  }

  async function resume() {
    if (busy) return;
    busy = "resume";
    try {
      const { status } = await resumeQuota(session.id, ...(remotePlan ? [remotePlan] : []));
      if (status === "resumed") toasts.info(m.plangate_repair_sent());
      else if (status === "unreachable") failed(m.planpanel_quota_unreachable());
      else if (status === "not-stalled") toasts.info(m.planpanel_quota_not_stalled());
      else failed(m.planpanel_quota_failed());
    } catch {
      failed(m.planpanel_quota_failed());
    } finally {
      busy = null;
    }
  }

  async function review() {
    if (busy) return;
    busy = "review";
    try {
      const status = await reviewPlan(session.id, ...(remotePlan ? [remotePlan] : []));
      if (planReviewStarted(status)) toasts.info(m.plangate_review_started());
      else if (status === "plan-unavailable") toasts.info(m.gitrail_review_plan_unavailable());
      else if (isPlanReviewError(status)) failed(m.gitrail_review_plan_failed());
      else toasts.info(m.plangate_review_skipped_stalled());
    } catch {
      failed(m.gitrail_review_plan_failed());
    } finally {
      busy = null;
    }
  }

  async function dismiss() {
    if (busy) return;
    busy = "dismiss";
    try {
      const { status } = await dismissQuota(session.id, ...(remotePlan ? [remotePlan] : []));
      if (status === "not-stalled") toasts.info(m.planpanel_quota_not_stalled());
      else if (status !== "dismissed") failed(m.planpanel_quota_failed());
    } catch {
      failed(m.planpanel_quota_failed());
    } finally {
      busy = null;
    }
  }

  async function send() {
    const text = draft.trim();
    if (!text || busy) return;
    busy = "send";
    try {
      await replySession(session.id, text, ...(remotePlan ? [{ owner: remotePlan }] : []));
      editing = false;
      toasts.info(m.plangate_repair_sent());
    } catch {
      failed(m.plangate_repair_send_failed());
    } finally {
      busy = null;
    }
  }

  function openEditor() {
    draft = repairDraft();
    editing = true;
  }
</script>

{#if reviewingAtCap}
  <section class="pgb" aria-label={m.plangate_title()}>
    <p class="pgb-eyebrow">
      <span class="pgb-dot" aria-hidden="true"></span>{m.plangatebar_reviewing_eyebrow()}
    </p>
    <div class="pgb-text">
      <h2 class="pgb-headline">{m.plangatebar_reviewing_headline()}</h2>
      <p class="pgb-body">{m.plangatebar_reviewing_body()}</p>
    </div>
    <div class="pgb-actions">
      <button type="button" class="pgb-btn" onclick={() => (planOpen = true)}>
        {m.plangate_menu_open_plan()}
      </button>
    </div>
  </section>
{:else if stalled && gate}
  <section
    class="pgb is-stopped"
    aria-label={m.plangate_title()}
    {@attach fromAction(coachTarget, () => "plan-gate-bar")}
  >
    <p class="pgb-eyebrow">
      {m.plangatebar_stopped_eyebrow()}
      <span class="pgb-rounds">
        {m.plangatebar_rounds_spent({ round: Math.min(gate.round, gate.cap), cap: gate.cap })}
      </span>
    </p>
    <div class="pgb-text">
      <h2 class="pgb-headline">
        {findings.length > 0
          ? m.plangatebar_stopped_headline({ count: findings.length })
          : m.plangatebar_stopped_headline_plain()}
      </h2>
      <p class="pgb-body">{m.plangatebar_stopped_body()}</p>
    </div>

    {#if editing}
      <div class="pgb-editor">
        <label class="pgb-label" for={draftId}>{m.plangatebar_editor_label()}</label>
        <textarea id={draftId} bind:value={draft} rows="8" disabled={busy !== null}></textarea>
        <div class="pgb-actions">
          <button
            type="button"
            class="pgb-btn primary"
            disabled={busy !== null || !draft.trim()}
            onclick={send}
          >
            {m.plangate_menu_editor_send()}
          </button>
          <button
            type="button"
            class="pgb-btn"
            disabled={busy !== null}
            onclick={() => (draft = repairDraft())}
          >
            {m.plangate_menu_editor_reset()}
          </button>
          <button
            type="button"
            class="pgb-btn"
            disabled={busy !== null}
            onclick={() => (editing = false)}
          >
            {m.common_cancel()}
          </button>
        </div>
      </div>
    {:else}
      <div class="pgb-actions">
        <button type="button" class="pgb-btn primary" disabled={busy !== null} onclick={resume}>
          {m.plangatebar_resume()}
        </button>
        <button type="button" class="pgb-btn" disabled={busy !== null} onclick={review}>
          {m.plangate_menu_rereview()}
        </button>
        <button type="button" class="pgb-btn" disabled={busy !== null} onclick={openEditor}>
          {m.plangatebar_message()}
        </button>
        <button type="button" class="pgb-btn" onclick={() => (planOpen = true)}>
          {m.plangate_menu_open_plan()}
        </button>
        <button type="button" class="pgb-btn quiet" disabled={busy !== null} onclick={dismiss}>
          {m.plangatebar_take_over()}
        </button>
      </div>
      <dl class="pgb-outcomes">
        <dt>{m.plangatebar_resume()}</dt>
        <dd>{m.plangatebar_resume_outcome({ cap: gate.cap })}</dd>
        <dt>{m.plangate_menu_rereview()}</dt>
        <dd>{m.plangatebar_review_outcome()}</dd>
        <dt>{m.plangatebar_take_over()}</dt>
        <dd>{m.plangatebar_take_over_outcome()}</dd>
      </dl>
    {/if}

    {#if shownFindings.length > 0}
      <div class="pgb-findings">
        <p class="pgb-label">{m.planpanel_findings()}</p>
        <ol>
          {#each shownFindings as finding, i (i)}
            <li>
              <span class="pgb-num" aria-hidden="true">
                {String(i + 1).padStart(2, "0")}
              </span>{finding}
            </li>
          {/each}
        </ol>
        {#if hiddenFindings > 0}
          <p class="pgb-more">{m.plangatebar_findings_more({ count: hiddenFindings })}</p>
        {/if}
      </div>
    {/if}
  </section>
{/if}

{#if planOpen}
  <PlanPanel {session} onclose={() => (planOpen = false)} />
{/if}

<style>
  .pgb {
    display: flex;
    flex-direction: column;
    flex: none;
    gap: 10px;
    min-width: 0;
    padding: 10px 12px;
    background: color-mix(in oklab, var(--color-muted) 6%, var(--color-panel));
    border: 1px solid var(--color-line-bright);
    font-size: var(--fs-meta);
  }
  /* Needs-you: the same amber hairline + wash the build queue uses for an awaiting action. */
  .pgb.is-stopped {
    background: color-mix(in oklab, var(--color-amber) 4%, var(--color-panel));
    border-top-color: var(--color-amber);
  }
  .pgb-eyebrow {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 10px;
    margin: 0;
    color: var(--color-amber);
    font-size: var(--fs-micro);
    letter-spacing: 0.16em;
    text-transform: uppercase;
  }
  .pgb-rounds {
    color: var(--color-ink);
    letter-spacing: 0.08em;
    font-variant-numeric: tabular-nums;
  }
  .pgb-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-amber);
  }
  .pgb-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 760px;
  }
  .pgb-headline {
    margin: 0;
    color: var(--color-ink-bright);
    font-size: var(--fs-lg);
    font-weight: 600;
    line-height: 1.3;
    text-wrap: pretty;
  }
  .pgb-body {
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    text-wrap: pretty;
  }
  .pgb-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pgb-btn {
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    min-height: 32px;
    padding: 0 12px;
    color: var(--color-ink);
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    cursor: pointer;
  }
  .pgb-btn:hover:not(:disabled) {
    background: var(--color-hover);
  }
  .pgb-btn:focus-visible {
    background: var(--color-hover);
    border-color: var(--color-amber);
    outline: none;
  }
  .pgb-btn.primary {
    border-color: var(--color-amber);
    color: var(--color-ink-bright);
    font-weight: 600;
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  .pgb-btn.quiet {
    border-color: transparent;
    color: var(--color-muted);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .pgb-btn:disabled {
    cursor: not-allowed;
    color: var(--color-faint);
    border-color: var(--color-line);
    box-shadow: none;
  }
  .pgb-outcomes {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    max-width: 760px;
    margin: 0;
    line-height: 1.4;
  }
  .pgb-outcomes dt,
  .pgb-label {
    margin: 0;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  .pgb-outcomes dd {
    margin: 0;
    color: var(--color-ink);
  }
  .pgb-findings,
  .pgb-editor {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .pgb-findings {
    padding-top: 8px;
    border-top: 1px solid var(--color-line-bright);
  }
  .pgb-findings ol {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--color-ink);
    font-size: var(--fs-base);
  }
  .pgb-findings li {
    display: flex;
    gap: 10px;
  }
  .pgb-num {
    flex: none;
    color: var(--color-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    line-height: 1.7;
  }
  .pgb-more {
    margin: 0;
    color: var(--color-muted);
  }
  textarea {
    width: 100%;
    min-height: 160px;
    resize: vertical;
    padding: 9px 10px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: var(--color-inset);
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-base);
    line-height: 1.4;
  }
  textarea:focus {
    border-color: var(--color-line-bright);
    outline: none;
  }
  /* 44px touch targets on coarse pointers, and one outcome per line. */
  @media (max-width: 768px) {
    .pgb-btn {
      min-height: 44px;
    }
    .pgb-outcomes {
      grid-template-columns: minmax(0, 1fr);
    }
    .pgb-outcomes dd {
      margin-bottom: 4px;
    }
  }
</style>
