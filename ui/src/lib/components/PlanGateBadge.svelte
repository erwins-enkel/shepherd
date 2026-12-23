<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { remotePlanContext } from "#lib/remote-plan.svelte.js";
  const remotePlan = remotePlanContext();
  const planGates = remotePlan?.gates ?? localGates;
  const spawnNotices = remotePlan?.notices ?? localNotices;

  import type { Session } from "#lib/types.js";
  import { planGates as localGates, spawnNotices as localNotices } from "#lib/reviews.svelte.js";
  import { composePlanGateTooltip, planGateChip, planGateStalledNow } from "./plan-gate-badge";
  import PlanPanel from "./PlanPanel.svelte";
  import PlanGateMenu from "./PlanGateMenu.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { environmentLabel } from "#lib/reviewer-env.js";
  import { replySession, reviewPlan, isPlanReviewError } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { clock } from "#lib/now.svelte.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";

  // allowView (default true): whether to surface the read-only "view"/PLAN chip during
  // execution. The dense session-list surface (UnitRow) passes false so this chip
  // lives only in the per-session top bar (issue #809); see plan-gate-badge.ts.
  let {
    session,
    allowView = true,
    interactive = true,
    pulseReady = false,
    labelOverride = null,
    fallbackLabel = null,
    fallbackTitle = null,
    openPanelTick = 0,
    tip = false,
  }: {
    session: Session;
    allowView?: boolean;
    // D4 (docs/design/mobile-herd): on a coarse pointer this badge is a READ-ONLY readout,
    // not a tap target. Its ~15px box cannot meet iOS HIG 44x44, and five of them stack in one
    // card — inflating them would push the card past 200px. The action moves to the detail
    // screen, which the card tap already opens. Default true leaves desktop untouched.
    interactive?: boolean;
    pulseReady?: boolean;
    labelOverride?: string | null;
    fallbackLabel?: string | null;
    fallbackTitle?: string | null;
    // monotonic tick bumped by the row's "Answer" hold CTA → opens PlanPanel directly
    openPanelTick?: number;
    // `tip` (Herd card only): the quota="plan" fallback swaps its native title for
    // the styled statusTip tooltip.
    tip?: boolean;
  } = $props();

  const gate = $derived(planGates.map[session.id]);
  // #1944: a clamped or refused reviewer spawn. NOT a verdict — it adorns whatever chip the gate
  // already resolves to rather than becoming a chip kind of its own, so a truncated review reads as
  // "this verdict, with a caveat" and a refused one as "no verdict happened here".
  const notice = $derived(spawnNotices.for(session.id, "plan"));
  const reviewing = $derived(planGates.isReviewing(session.id));
  const chip = $derived(planGateChip(session, gate, reviewing, { allowView }));
  const pulseClass = $derived(pulseReady && chip.kind === "ready" ? " pg-pulse-ready" : "");
  const stalled = $derived(planGateStalledNow(session, gate, reviewing, clock.current));
  const stalledActionsVisible = $derived(stalled);
  // Reviewer identity (CLI · model · effort) for the in-flight run — carried on the reviewing signal
  // (+ bootstrap); falls back to the persisted gate fields. Surfaced only in the tooltip here (the
  // dense chip label stays short). Null when no real provider is resolved → plain reviewing tip.
  const liveReviewEnv = $derived(planGates.reviewerEnvFor(session.id));
  const reviewProvider = $derived(liveReviewEnv?.provider ?? gate?.reviewerProvider ?? null);
  const reviewerIdentity = $derived(
    reviewProvider
      ? environmentLabel(
          reviewProvider,
          liveReviewEnv?.provider ? liveReviewEnv.model : gate?.reviewerModel,
          liveReviewEnv?.provider ? liveReviewEnv.effort : gate?.reviewerEffort,
        )
      : null,
  );

  let open = $state(false);
  let btnEl = $state<HTMLButtonElement>();
  let menu = $state<{ anchor: DOMRect; autoFocus: boolean } | null>(null);
  let busy = $state<"send" | "review" | null>(null);

  // The row's "Answer" hold CTA bumps openPanelTick → open PlanPanel directly (mirrors
  // Viewport's openPreviewTick/lastPreviewTick idiom). Bypasses toggle(), which would open
  // PlanGateMenu instead of the panel when the chip is stalled.
  let lastPanelTick = 0;
  $effect(() => {
    // Guard on chip.kind !== "none": the quota="plan" fallback branch renders only
    // when chip.kind === "none", and there is no plan to view then — so a tick bump
    // in the fallback state must never mount a PlanPanel.
    if (openPanelTick > 0 && openPanelTick !== lastPanelTick && chip.kind !== "none") {
      open = true; // open PlanPanel directly — NOT toggle()
    }
    lastPanelTick = openPanelTick;
  });

  const title = $derived(
    composePlanGateTooltip(
      chip,
      gate,
      {
        fallback: m.plangate_title(),
        planning: m.plangate_tip_planning(),
        reviewing: reviewerIdentity
          ? m.plangate_tip_reviewing_env({ env: reviewerIdentity })
          : m.plangate_tip_reviewing(),
        changes: m.plangate_tip_changes(),
        changesStalled: m.plangate_tip_changes_stalled(),
        ready: m.plangate_tip_ready(),
        error: m.plangate_tip_error(),
        view: m.plangate_tip_view(),
        edited: m.plangate_tip_edited(),
      },
      { stalledActionsVisible },
    ),
  );
  // Appended, never substituted: the operator still needs the gate's own tooltip.
  const noticeTip = $derived(
    notice?.severity === "failed"
      ? m.spawnnotice_tip_failed({ detail: notice.detail })
      : notice?.severity === "clamped"
        ? m.spawnnotice_tip_clamped({ detail: notice.detail })
        : null,
  );
  const fullTitle = $derived(noticeTip ? `${title}\n\n${noticeTip}` : title);

  function closeMenu() {
    menu = null;
  }

  function openMenu(autoFocus: boolean) {
    if (!stalled || !btnEl) return;
    menu = { anchor: btnEl.getBoundingClientRect(), autoFocus };
  }

  function toggle(e: MouseEvent) {
    e.stopPropagation();
    if (stalled) {
      if (menu) closeMenu();
      else openMenu(true);
      return;
    }
    open = true;
  }

  function findingsText(): string {
    const findings = gate?.findings ?? [];
    if (findings.length > 0) return findings.map((f, i) => `${i + 1}. ${f}`).join("\n");
    const body = gate?.body?.trim();
    return body ? body : m.plangate_repair_no_findings();
  }

  function repairDraft(): string {
    return m.plangate_repair_steer({ findings: findingsText() });
  }

  async function sendChanges(text = repairDraft()) {
    if (!gate || busy) return;
    const draft = text.trim();
    if (!draft) return;
    busy = "send";
    try {
      await replySession(session.id, draft, ...(remotePlan ? [{ owner: remotePlan }] : []));
      closeMenu();
      toasts.info(m.plangate_repair_sent(), { key: `plan-repair:${session.id}` });
    } catch {
      toasts.info(m.plangate_repair_send_failed(), {
        sticky: true,
        alert: true,
        key: `plan-repair:${session.id}`,
        action: { label: m.common_retry(), run: () => sendChanges(draft) },
      });
    } finally {
      busy = null;
    }
  }

  function reviewFailed() {
    toasts.info(m.gitrail_review_plan_failed(), {
      alert: true,
      key: `review-plan:${session.id}`,
    });
  }

  async function reviewAgain() {
    if (busy || reviewing) return;
    busy = "review";
    try {
      const status = await reviewPlan(session.id, ...(remotePlan ? [remotePlan] : []));
      // Keep the menu open on error so the operator can retry.
      if (isPlanReviewError(status)) return reviewFailed();
      if (status === "started") toasts.info(m.plangate_review_started());
      else if (status === "started-at-cap")
        // 12s + hover-pause (alert), not the 4s notice tier: this warns that the run the
        // operator just paid for will not deliver its findings. Keyed so repeat clicks replace.
        toasts.info(m.plangate_review_at_cap(), {
          alert: true,
          key: `review-plan-at-cap:${session.id}`,
        });
      else if (!planGates.isReviewing(session.id)) {
        if (status === "plan-unavailable") toasts.info(m.gitrail_review_plan_unavailable());
        if (status === "skipped") toasts.info(m.plangate_review_skipped_stalled());
      }
      closeMenu();
    } catch {
      reviewFailed();
    } finally {
      busy = null;
    }
  }
</script>

{#if chip.kind !== "none"}
  {#snippet chipLabel()}
    {#if chip.kind === "reviewing"}
      <span class="rev-dot" aria-hidden="true"></span>{m.plangate_reviewing()}
    {:else if labelOverride}
      {labelOverride}
    {:else if chip.kind === "changes"}
      {m.plangate_changes({ round: chip.round, cap: chip.cap })}
    {:else if chip.kind === "ready"}
      {m.plangate_ready()}
    {:else if chip.kind === "error"}
      {m.plangate_error()}
    {:else if chip.kind === "view"}
      {m.plangate_view()}
    {:else if chip.kind === "edited"}
      {m.plangate_edited()}
    {:else}
      {m.plangate_planning()}
    {/if}
  {/snippet}
  {#if !interactive}
    <!-- D4: coarse pointer — read-only readout; the action lives in the detail screen. -->
    <span
      class={[
        ["pg-badge pg-", chip.kind, pulseClass].join(""),
        {
          "pg-stalled": stalled,
          "pg-noticed-clamped": notice?.severity === "clamped",
          "pg-noticed-failed": notice?.severity === "failed",
        },
      ]}
      role="img"
      aria-label={fullTitle}
      title={tip ? undefined : fullTitle}
      {@attach fromAction(statusTip, () => (tip ? { text: fullTitle } : null))}
    >
      {@render chipLabel()}
    </span>
  {:else}
    <button
      bind:this={btnEl}
      type="button"
      class={[
        ["pg-badge pg-", chip.kind, pulseClass].join(""),
        {
          "pg-stalled": stalled,
          "pg-noticed-clamped": notice?.severity === "clamped",
          "pg-noticed-failed": notice?.severity === "failed",
        },
      ]}
      title={fullTitle}
      {@attach fromAction(coachTarget, () => "spawn-notice-badge")}
      aria-haspopup={stalled ? "menu" : undefined}
      aria-expanded={stalled ? menu !== null : undefined}
      onclick={toggle}
      oncontextmenu={(e) => {
        if (!stalled) return;
        e.preventDefault();
        e.stopPropagation();
        openMenu(true);
      }}
    >
      {@render chipLabel()}
    </button>
  {/if}
{:else if fallbackLabel}
  <span
    class="pg-badge pg-changes pg-stalled pg-fallback"
    title={tip ? undefined : (fallbackTitle ?? fallbackLabel)}
    role="img"
    aria-label={fallbackTitle ?? fallbackLabel}
    {@attach fromAction(statusTip, () => (tip ? { text: fallbackTitle ?? fallbackLabel } : null))}
  >
    {fallbackLabel}
  </span>
{/if}

{#if menu}
  <PlanGateMenu
    anchor={menu.anchor}
    opener={btnEl}
    busy={busy !== null}
    autoFocus={menu.autoFocus}
    draftText={repairDraft()}
    onopenplan={() => {
      closeMenu();
      open = true;
    }}
    onsendchanges={sendChanges}
    onreview={reviewAgain}
    onclose={closeMenu}
  />
{/if}

{#if open}
  <PlanPanel {session} onclose={() => (open = false)} />
{/if}

<style>
  /* #1944 spawn-notice adornment: a corner pip on whatever chip the gate resolved to. TWO tones,
     because the two states mean different things and must not read alike — warn = the review ran
     on a TRUNCATED prompt (there is a verdict, trust it less); red = the spawn was REFUSED (there
     is no verdict at all). Semantic hues per the design system: --status-warn for the caveat,
     --status-blocked for the failure. Never green, never amber-as-in-flight. */
  .pg-noticed-clamped,
  .pg-noticed-failed {
    position: relative;
  }
  .pg-noticed-clamped::before,
  .pg-noticed-failed::before {
    content: "";
    position: absolute;
    top: -2px;
    right: -2px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    pointer-events: none;
  }
  .pg-noticed-clamped::before {
    background: var(--status-warn);
  }
  .pg-noticed-failed::before {
    background: var(--status-blocked);
  }
  .pg-badge {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    white-space: nowrap;
    color: var(--color-muted);
    background: transparent;
    font-family: inherit;
    cursor: pointer;
  }
  .pg-badge:hover {
    border-color: var(--color-line-bright);
  }
  .pg-changes {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .pg-stalled {
    background: color-mix(in srgb, var(--color-amber) 8%, transparent);
  }
  .pg-fallback {
    display: inline-block;
    cursor: default;
  }
  .pg-ready {
    border-color: var(--color-green);
    color: var(--color-green);
    font-weight: 600;
  }
  .pg-pulse-ready {
    position: relative;
    background: color-mix(in srgb, var(--color-green) 8%, transparent);
  }
  .pg-pulse-ready::after {
    content: "";
    position: absolute;
    inset: -3px;
    border: 1px solid color-mix(in srgb, var(--color-green) 45%, transparent);
    border-radius: 4px;
    pointer-events: none;
    opacity: 0;
    transform: scale(0.96);
    animation: pg-ready-pulse 2s ease-out infinite;
  }
  .pg-pulse-ready:hover::after,
  .pg-pulse-ready:focus-visible::after {
    animation: none;
    opacity: 0;
  }
  .pg-error {
    color: var(--color-faint);
  }
  /* read-only re-open of the signed-off plan during execution (issue #809). Lives only in
     the per-session top bar (the dense list cards opt out via allowView=false), so it can
     afford to read as a real control rather than a whisper: legible ink + a visible resting
     border. Stays NEUTRAL — green is reserved for READY, amber for in-flight; a parked,
     read-only plan is passive, so it must not borrow a semantic hue. */
  .pg-view {
    color: var(--color-ink);
    border-color: var(--color-line-bright);
    font-weight: 500;
  }
  .pg-view:hover {
    color: var(--color-ink-bright);
  }
  /* #2224: the approved plan has been edited since sign-off. Same read-only surface as .pg-view
     (it opens the panel, nothing else), toned amber because what the panel shows is no longer what
     the agent is working from — and the re-review that fixes that can re-gate the session. */
  .pg-edited {
    border-color: var(--color-amber);
    color: var(--color-amber);
    font-weight: 500;
  }
  /* plan reviewer running now: amber outline + pulsing dot (mirrors CriticBadge) */
  .pg-reviewing {
    border-color: var(--color-amber);
    color: var(--color-amber);
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .rev-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-amber);
    /* functional status motion — exempt from the reduced-motion blanket (app.css) */
    animation: pg-pulse 1.1s ease-in-out infinite !important;
  }
  @keyframes pg-pulse {
    0%,
    100% {
      opacity: 0.3;
    }
    50% {
      opacity: 1;
    }
  }
  @keyframes pg-ready-pulse {
    0% {
      opacity: 0.48;
      transform: scale(0.96);
    }
    70%,
    100% {
      opacity: 0;
      transform: scale(1.18);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pg-pulse-ready::after {
      animation: none;
      opacity: 0;
    }
  }
</style>
