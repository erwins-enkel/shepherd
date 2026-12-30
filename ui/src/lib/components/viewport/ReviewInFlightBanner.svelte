<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { remotePlanContext } from "#lib/remote-plan.svelte.js";
  const remotePlan = remotePlanContext();
  const planGates = remotePlan?.gates ?? localGates;

  import type { Session, SessionActivity, SessionStatus } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import {
    reviews,
    planGates as localGates,
    repoConfig,
    MAX_ACTIVITY_LINES,
  } from "#lib/reviews.svelte.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import {
    activeReworkBannerState,
    reviewBannerState,
    cancelledBannerState,
    elapsedMinutes,
    type BannerState,
    type ReviewKind,
  } from "#lib/review-banner.js";
  import { cancelReview, holdReview, planReviewStarted, reviewPlan, reviewPr } from "#lib/api.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import {
    reviewCancelExplanation,
    reviewHoldExplanation,
    reviewRestartExplanation,
    reviewResumeExplanation,
  } from "#lib/tooltips/explanations.js";
  import { planStallStatus } from "#lib/plan-status.js";
  import { addressStallStatus } from "#lib/review-status.js";
  import { clock } from "#lib/now.svelte.js";
  import { elapsed } from "#lib/format.js";
  import { environmentLabel } from "#lib/reviewer-env.js";
  import { showsBottomStrip } from "#lib/bottom-strip.js";

  // Non-blocking signal that an in-flight PR-critic / plan-gate review is running and
  // may steer this session when it concludes (issue #1022). A critic review that cannot
  // paste here (auto-address off / streak at cap) still shows, as a progress-only tier;
  // otherwise it escalates if the operator types mid-review. Flips to a brief
  // auto-dismissing conclusion tier. The operator can hold the review (its
  // result waits for Resume) or cancel it (then Restart), from any in-flight tier.
  let {
    session,
    dStatus,
    activity,
    keystrokes,
    tab,
    height = $bindable(0),
    active = $bindable(false),
    inflight = $bindable(false),
  }: {
    session: Session;
    dStatus: SessionStatus;
    activity?: SessionActivity;
    keystrokes: number;
    tab: string;
    height?: number;
    /** Logical "this banner occupies the strip" signal (mirrors the render
     *  condition below). Bound out so a sibling status banner (CiRunningBanner)
     *  can suppress itself synchronously — no offsetHeight/paint race. */
    active?: boolean;
    /** True iff the banner is showing its in-flight tier (a review runs off-screen,
     *  the session PTY is idle). Bound out so the Viewport can dim the terminal only
     *  in that phase — not during addressing (agent works in the PTY) or conclusion. */
    inflight?: boolean;
  } = $props();

  // Live in-flight flags (mutually exclusive: plan-gate = planning phase, critic =
  // post-PR, so never both at once).
  const criticReviewing = $derived(!remotePlan && reviews.isReviewing(session.id));
  const critic = $derived(remotePlan ? undefined : reviews.map[session.id]);
  const planReviewing = $derived(planGates.isReviewing(session.id));
  const liveKind = $derived<ReviewKind | null>(
    criticReviewing ? "critic" : planReviewing ? "plangate" : null,
  );

  // Live rolling activity feed of whichever reviewer is in flight (oldest→newest, ≤
  // MAX_ACTIVITY_LINES). Rendered as the tail preview under the in-flight headline: the reviewer
  // runs off-screen in its own worktree, so this is the operator's only window into what it's
  // doing. Verbatim tool-use lines (e.g. "$ git diff", "read poller.ts") — NOT translated.
  const feed = $derived<string[]>(
    liveKind === "critic"
      ? reviews.activityFeed(session.id)
      : liveKind === "plangate"
        ? planGates.activityFeed(session.id)
        : [],
  );

  // The reviewer is a separate job from the task session shown above the terminal. Read the
  // environment captured for whichever review kind is live so the banner identifies that job,
  // not the task agent. A legacy run with no resolved provider stays visually unchanged.
  const reviewerEnv = $derived(
    liveKind === "critic"
      ? reviews.reviewerEnvFor(session.id)
      : liveKind === "plangate"
        ? planGates.reviewerEnvFor(session.id)
        : null,
  );
  // Operator hold of the live review (server-driven via `session:review-held`).
  const held = $derived(
    liveKind === "critic"
      ? reviews.isHeld(session.id)
      : liveKind === "plangate"
        ? planGates.isHeld(session.id)
        : false,
  );

  const reviewerIdentity = $derived(
    reviewerEnv?.provider
      ? environmentLabel(reviewerEnv.provider, reviewerEnv.model, reviewerEnv.effort)
      : null,
  );

  // Session's effective autopilot (mirrors src/effective-autopilot.ts): per-session
  // override wins, else the repo default. `auto` (drain) also auto-releases plans.
  const autoReleased = $derived(
    session.auto ||
      (session.autopilotEnabled ??
        (!remotePlan && (repoConfig.autopilot[session.repoPath] ?? false))),
  );

  // Sticky escalation + the brief conclusion tier are the only reactive bits the
  // display reads; the snapshots and transition bookkeeping are plain locals so
  // they neither leak as effect deps nor force re-runs.
  let escalated = $state(false);
  let conclusion = $state<BannerState | null>(null);
  // Sticky "cancelled" tier: the kind the operator cancelled, until Restart / dismiss / a new run.
  let cancelled = $state<ReviewKind | null>(null);
  let pending = $state(false);
  let actionError = $state<string | null>(null);
  // Set before the cancel request so the run-end edge it causes (which may arrive over the socket
  // before OR after the HTTP reply) becomes the cancelled tier, not a "nothing pasted" flash.
  let cancelRequested = false;

  let prevInFlight = false;
  let snapshotRound = 0;
  let snapshotKeystrokes = 0;
  let entryKind: ReviewKind = "critic";
  let conclusionTimer: ReturnType<typeof setTimeout> | undefined;

  function resolveConclusion(kind: ReviewKind) {
    const isPlan = kind === "plangate";
    const verdict = isPlan ? planGates.map[session.id] : critic;
    if (!verdict) {
      conclusion = null; // nothing landed → nothing to confirm
      return;
    }
    const newRound = isPlan
      ? (verdict as { round: number }).round
      : (verdict as { addressRound: number }).addressRound;
    const delivered = newRound > snapshotRound;
    conclusion = reviewBannerState({
      kind,
      phase: "conclusion",
      escalated: false,
      held: false,
      autoAddressOn: !remotePlan && (repoConfig.autoAddress[session.repoPath] ?? false),
      verdict: isPlan ? undefined : critic,
      decision: verdict.decision,
      delivered,
      autoReleased,
    });
    clearTimeout(conclusionTimer);
    conclusionTimer = setTimeout(() => (conclusion = null), 4000);
  }

  // A run starts: snapshot the prior round + keystrokes and clear every per-run tier.
  function onRunStart() {
    entryKind = criticReviewing ? "critic" : "plangate";
    snapshotRound =
      entryKind === "critic"
        ? (critic?.addressRound ?? 0)
        : (planGates.map[session.id]?.round ?? 0);
    snapshotKeystrokes = keystrokes;
    escalated = false;
    clearTimeout(conclusionTimer);
    conclusion = null;
    cancelled = null;
    actionError = null;
    cancelRequested = false;
  }

  // A run ends: the operator's own cancel becomes the cancelled tier, anything else concludes.
  function onRunEnd() {
    if (!cancelRequested) return resolveConclusion(entryKind);
    cancelRequested = false;
    cancelled = entryKind;
  }

  // Transition tracker: treats the FIRST observation of in-flight as an entry
  // (prevInFlight starts false), so a mount mid-review (page reload / terminal
  // opened while a review runs) snapshots the prior round correctly instead of
  // later reporting a false "nothing pasted". Also drives sticky escalation.
  $effect(() => {
    const nowInFlight = criticReviewing || planReviewing;
    if (nowInFlight && !prevInFlight) onRunStart();
    else if (!nowInFlight && prevInFlight) onRunEnd();
    prevInFlight = nowInFlight;
    // sticky escalation: any keystroke after the entry snapshot, while in-flight
    if (nowInFlight && keystrokes > snapshotKeystrokes) escalated = true;
  });

  $effect(() => () => clearTimeout(conclusionTimer));

  // The conclusion tier (if active) wins; otherwise the live in-flight predicate.
  const liveReviewView = $derived<BannerState>(
    reviewBannerState({
      kind: liveKind,
      phase: "in-flight",
      escalated,
      held,
      autoAddressOn: !remotePlan && (repoConfig.autoAddress[session.repoPath] ?? false),
      verdict: critic,
      decision: undefined,
      delivered: false,
      autoReleased,
    }),
  );

  const activeReworkView = $derived<BannerState>(
    activeReworkBannerState({
      planPhase: session.planPhase,
      dStatus,
      planGate: planGates.map[session.id],
      planReviewing,
      // A stalled/timed-out loop is no longer active rework (the genuine in-flight "final" round
      // is not "stalled"); clock.current ticks so it flips when the timeout elapses.
      planStalled: planGates.map[session.id]
        ? planStallStatus(planGates.map[session.id]!, clock.current) === "stalled"
        : false,
      review: critic,
      criticReviewing,
      criticStalled: critic ? addressStallStatus(critic!, clock.current) === "stalled" : false,
      activitySummary: activity?.summary,
    }),
  );

  const view = $derived<BannerState>(
    conclusion ??
      (liveReviewView.show
        ? liveReviewView
        : cancelled
          ? cancelledBannerState(cancelled)
          : activeReworkView),
  );

  async function act(action: () => Promise<void>) {
    if (pending) return;
    pending = true;
    actionError = null;
    try {
      await action();
    } catch (e) {
      actionError = m.reviewbanner_action_failed({
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      pending = false;
    }
  }

  function toggleHold() {
    const kind = liveKind;
    const next = !held;
    void act(async () => {
      await holdReview(session.id, next, ...(remotePlan ? [remotePlan] : []));
      // Reflect at once; the `session:review-held` echo is idempotent.
      if (kind) (kind === "plangate" ? planGates : reviews).held.set(session.id, next);
    });
  }

  function cancel() {
    const kind = liveKind;
    if (!kind) return;
    cancelRequested = true;
    void act(async () => {
      try {
        await cancelReview(session.id, ...(remotePlan ? [remotePlan] : []));
        cancelled = kind;
      } catch (e) {
        cancelRequested = false;
        // The run ended on its own (e.g. it was already finalizing): show its real conclusion.
        if (cancelled) {
          cancelled = null;
          resolveConclusion(kind);
        }
        throw e;
      }
    });
  }

  function restart() {
    const kind = cancelled;
    if (!kind) return;
    void act(async () => {
      if (kind === "critic") {
        const status = await reviewPr(session.id);
        if (status !== "started") throw new Error(status);
      } else {
        const status = await reviewPlan(session.id, ...(remotePlan ? [remotePlan] : []));
        if (!planReviewStarted(status)) throw new Error(status);
      }
      cancelled = null;
    });
  }

  function dismissCancelled() {
    cancelled = null;
    actionError = null;
  }

  function bannerText(s: BannerState): string {
    if (!s.show) return "";
    if (s.phase === "addressing") {
      const work =
        s.summary ??
        (s.fallbackKey === "reviewbanner_rework_plan_fallback"
          ? m.reviewbanner_rework_plan_fallback()
          : m.reviewbanner_rework_critic_fallback());
      return s.round != null && s.cap != null
        ? m.reviewbanner_rework_count({ round: s.round, cap: s.cap, work })
        : m.reviewbanner_rework_bare({ work });
    }
    switch (s.copyKey) {
      case "reviewbanner_calm":
        return m.reviewbanner_calm();
      case "reviewbanner_escalated":
        return m.reviewbanner_escalated();
      case "reviewbanner_held":
        return m.reviewbanner_held();
      case "reviewbanner_watch":
        return m.reviewbanner_watch();
      case "reviewbanner_cancelled":
        return m.reviewbanner_cancelled();
      case "reviewbanner_pasted":
        return m.reviewbanner_pasted();
      case "reviewbanner_nothing":
        return m.reviewbanner_nothing();
      case "reviewbanner_released":
        return m.reviewbanner_released();
      case "reviewbanner_awaiting_go":
        return m.reviewbanner_awaiting_go();
      case "reviewbanner_errored":
        return m.reviewbanner_errored();
    }
  }

  // ✓ for a clean/delivered conclusion; ✕ once cancelled; ⚠ for the in-flight warning and errors.
  const icon = $derived(
    view.show && view.phase === "conclusion" && view.tone !== "errored"
      ? "✓"
      : view.show && view.phase === "cancelled"
        ? "✕"
        : "⚠",
  );
  const isHeldView = $derived(view.show && view.phase === "in-flight" && view.tone === "held");
  // Elapsed vs the run's hard deadline (PR critic only) — tells a slow critic from a stuck one.
  const runClock = $derived(
    reviewerEnv?.startedAt != null && reviewerEnv.timeoutMs != null
      ? m.reviewbanner_run_clock({
          elapsed: String(elapsedMinutes(reviewerEnv.startedAt, clock.current)),
          timeout: String(Math.round(reviewerEnv.timeoutMs / 60_000)),
        })
      : null,
  );
  // Reviewer identity line; while held it also says the reviewer is still working.
  const envLine = $derived(
    isHeldView
      ? [reviewerIdentity, m.reviewbanner_held_running()].filter(Boolean).join(" · ")
      : [reviewerIdentity, runClock].filter(Boolean).join(" · ") || null,
  );

  // Ticking elapsed time in the preview: proof of life while the reviewer is silent (before its
  // first tool call, or mid-run). Its own 1 s interval, not the shared 30 s `clock`, and only while
  // it shows. Hidden while held (like runClock) and when an older server sent no start time.
  const timerStart = $derived(
    view.show && view.phase === "in-flight" && !isHeldView
      ? (reviewerEnv?.startedAt ?? null)
      : null,
  );
  let now = $state(Date.now());
  $effect(() => {
    if (timerStart == null) return;
    now = Date.now();
    const id = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(id);
  });
  // startedAt is server time: elapsed() floors at 00:00 when this client's clock lags behind it.
  const timer = $derived(timerStart == null ? null : elapsed(timerStart, now));

  // While a review is running or the task agent is actively addressing REWORK,
  // lead with a rotating gear ("work is happening") instead of the static ⚠. The
  // brief conclusion tiers keep the static icon above — nothing is running there.
  const spinning = $derived(
    view.show && !isHeldView && (view.phase === "in-flight" || view.phase === "addressing"),
  );

  // Publish the banner's occupied height so the floating jump-to-latest button can
  // lift clear of it (issue: scroll button obscured by this banner). The bound
  // element mirrors the {#if} below. offsetHeight (via bind: on the element) is the
  // true occupied height incl. the 1px border-top. We ALSO seed it synchronously
  // here: this effect runs after DOM insertion but before paint, so the shared CSS
  // var is already correct on the button's first painted frame — no one-frame flash
  // under the banner, no spurious mount-time slide. bind:offsetHeight then keeps it
  // current across reflows (e.g. an orientation change re-wrapping the text).
  let bannerEl = $state<HTMLDivElement>();
  $effect(() => {
    const shown = view.show && showsBottomStrip(tab);
    if (active !== shown) active = shown; // logical occupancy signal for a sibling status banner (pre-paint)
    // Terminal-dim signal: only the in-flight tier (review runs off-screen, PTY idle). Narrowed
    // off `view` directly so TS sees the discriminant; NOT during addressing/conclusion.
    // Not while held: the operator holds a review precisely so they can work in the terminal.
    const preview =
      view.show && view.phase === "in-flight" && view.tone !== "held" && showsBottomStrip(tab);
    if (inflight !== preview) inflight = preview;
    if (!shown) {
      height = 0; // hidden branch: reset (the only place height is zeroed)
      return;
    }
    if (bannerEl) height = bannerEl.offsetHeight; // shown: seed pre-paint; never writes 0
  });
</script>

{#snippet pauseIcon(cls?: string)}
  <svg class={cls} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="6" y="5" width="4" height="14" rx="1" />
    <rect x="14" y="5" width="4" height="14" rx="1" />
  </svg>
{/snippet}

{#snippet crossIcon()}
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2.2"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
{/snippet}

{#if view.show && showsBottomStrip(tab)}
  <div
    class="review-banner"
    data-tone={view.tone}
    data-phase={view.phase}
    role="status"
    aria-live="polite"
    bind:this={bannerEl}
    bind:offsetHeight={height}
    {@attach fromAction(coachTarget, () => "review-inflight")}
  >
    <div class="rb-head">
      {#if spinning}
        <!-- Rotating cog: an inline SVG (not the ⚙ glyph, which renders as a color
             emoji ignoring currentColor and rotates off-center) so it tints to the
             tone accent and turns cleanly about its center. -->
        <svg
          class="rb-cog"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          />
        </svg>
      {:else if isHeldView}
        {@render pauseIcon("rb-pause")}
      {:else}
        <span class="rb-icon" aria-hidden="true">{icon}</span>
      {/if}
      <span class="rb-copy">
        <span class="rb-text">{bannerText(view)}</span>
        {#if view.phase === "in-flight" && envLine}
          <span class="rb-env">{envLine}</span>
        {:else if view.phase === "cancelled"}
          <span class="rb-env">{m.reviewbanner_cancelled_hint()}</span>
        {/if}
        {#if actionError}
          <span class="rb-error" role="alert">{actionError}</span>
        {/if}
      </span>
      {#if view.phase === "in-flight"}
        <span class="rb-actions">
          <!-- No Hold on the watch tier: its result is never pasted, so there is nothing to hold. -->
          {#if view.tone !== "watch"}
            <button
              type="button"
              class={["rb-btn", { primary: view.tone !== "calm" }]}
              disabled={pending}
              onclick={toggleHold}
              {@attach fromAction(coachTarget, () => "review-hold")}
              {@attach fromAction(statusTip, () => ({
                text: isHeldView ? reviewResumeExplanation() : reviewHoldExplanation(),
                stopClickPropagation: false,
              }))}
            >
              {#if isHeldView}
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path
                    d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"
                  />
                </svg>
                {m.reviewbanner_resume()}
              {:else}
                {@render pauseIcon()}
                {m.reviewbanner_hold()}
              {/if}
            </button>
          {/if}
          <button
            type="button"
            class="rb-btn danger"
            disabled={pending}
            onclick={cancel}
            {@attach fromAction(statusTip, () => ({
              text: reviewCancelExplanation(),
              stopClickPropagation: false,
            }))}
          >
            {@render crossIcon()}
            {m.reviewbanner_cancel()}
          </button>
        </span>
      {:else if view.phase === "cancelled"}
        <span class="rb-actions">
          <button
            type="button"
            class="rb-btn"
            disabled={pending}
            onclick={restart}
            {@attach fromAction(statusTip, () => ({
              text: reviewRestartExplanation(),
              stopClickPropagation: false,
            }))}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <path d="M3 3v5h5" />
            </svg>
            {m.reviewbanner_restart()}
          </button>
          <button
            type="button"
            class="rb-btn icon"
            aria-label={m.reviewbanner_dismiss()}
            onclick={dismissCancelled}
          >
            {@render crossIcon()}
          </button>
        </span>
      {/if}
    </div>
    {#if view.show && view.phase === "in-flight"}
      <!-- Live "tail -f" of the off-screen reviewer's actions. Reserves MAX_ACTIVITY_LINES rows
           (a fixed flex-basis) so the banner keeps a stable height across the whole in-flight phase
           as lines fill progressively → one xterm refit on enter/exit, not one per line; it only
           gives way when the banner's height cap bites in a short pane. aria-hidden: the polite
           headline is the announcement; a fast-updating feed or timer would spam a screen reader. -->
      <div class="rb-preview" style:--rb-pv-rows={MAX_ACTIVITY_LINES} aria-hidden="true">
        {#if feed.length === 0}
          <span class="rb-pv-wait">
            {timer
              ? m.reviewbanner_preview_waiting_elapsed({ elapsed: timer })
              : m.reviewbanner_preview_waiting()}
          </span>
        {:else}
          {#each feed.slice(0, -1) as line, i (i)}
            <span class="rb-pv-line">{line}</span>
          {/each}
          <div class="rb-pv-newest">
            <span class="rb-pv-line">{feed.at(-1)}</span>
            {#if timer}<span class="rb-pv-timer">{timer}</span>{/if}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  /* Bottom strip pinned to the terminal body, directly above the steer bar. The
     terminal reserves this height — .term-mount shrinks by --review-banner-h — so the
     strip sits BELOW the live prompt, not over it; the operator can still see and use
     the prompt while a review runs. Appearing/resizing it therefore intentionally
     triggers an xterm refit. Non-blocking: no scrim/blur — it does not seize
     interaction.

     Height is CAPPED (max-height below) so it can never bury the prompt:
     - min(50%, …): never eats more than half the terminal body.
     - calc(100% - 4rem): the reflow guarantee. Banner ≤ 100% - 4rem ⇒
       .term-mount (= 100% - --review-banner-h) stays ≥ its own 4rem floor, so the floor
       can never override the reserve and force an overlap. The live preview shrinks to fit
       (flex-shrink below); the banner bottoms out at its headline row (.rb-head is
       flex-shrink:0), so the guarantee holds for any usably-sized terminal. Only at the
       .vp-body 4rem floor (expanded-recap takeover), where nothing fits both a prompt and a
       banner, does a residual overlap of at most that one headline row remain.
     - box-sizing:border-box so the padding + 1px border fold INTO the cap (else the
       rendered box overshoots it and re-opens the overlap).
     - overflow:hidden so offsetHeight (→ --review-banner-h) equals the rendered box; any
       oversized content is clipped inside the cap instead of spilling below un-measured. */
  .review-banner {
    --accent-ink: var(--accent);
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    max-height: min(50%, calc(100% - 4rem));
    overflow: hidden;
    padding: 5px 10px;
    font-size: var(--fs-meta);
    color: var(--accent-ink);
    background: color-mix(in srgb, var(--accent) 14%, var(--color-head));
    border-top: 1px solid color-mix(in srgb, var(--accent) 55%, var(--color-line));
    animation: term-strip-in 0.14s ease; /* shared keyframes, app.css */
  }
  /* Prominence bump scoped to the in-flight tier only: the "review is running"
     message reads taller + larger, while the short-lived conclusion tiers keep
     the compact base size above. */
  .review-banner[data-phase="in-flight"],
  .review-banner[data-phase="addressing"],
  .review-banner[data-phase="cancelled"] {
    padding: 9px 12px;
    font-size: var(--fs-base);
  }
  /* Headline row (icon + message) — the former single-row flex layout. flex-shrink:0
     keeps it over a shrinking preview when the banner is capped; min-width:0 lets its
     .rb-text child actually ellipsize rather than force the head past the cap. */
  .rb-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    min-width: 0;
  }
  .rb-copy {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
  }
  .rb-error {
    color: var(--color-red);
    font-size: var(--fs-meta);
    line-height: 1.3;
  }
  /* Hold / cancel / restart — the .gbtn recipe (see /design-system), tinted to the tone accent. */
  .rb-actions {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
    margin-left: auto;
  }
  .rb-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--color-line));
    border-radius: 2px;
    color: var(--color-ink-bright);
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    padding: 4px 9px;
    white-space: nowrap;
    cursor: pointer;
  }
  .rb-btn svg {
    width: 12px;
    height: 12px;
    flex-shrink: 0;
  }
  .rb-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink);
  }
  .rb-btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .rb-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .rb-btn.primary {
    border-color: var(--accent);
    color: var(--accent-ink);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .rb-btn.danger {
    color: var(--color-red);
    border-color: color-mix(in srgb, var(--color-red) 45%, var(--color-line));
  }
  .rb-btn.danger:hover:not(:disabled) {
    border-color: var(--color-red);
    color: var(--color-red);
  }
  .rb-btn.icon {
    padding: 4px;
    border-color: transparent;
    color: var(--color-muted);
  }
  .rb-pause {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    color: var(--accent);
  }
  .rb-env {
    color: var(--color-muted);
    font-size: var(--fs-meta);
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  /* Live activity tail under the in-flight headline. Newest line pins to the bottom
     (justify-content:flex-end); the reserved height is MAX_ACTIVITY_LINES rows (--rb-pv-rows) so
     the banner keeps a STABLE height across the whole in-flight phase as lines fill in — one
     xterm refit on enter/exit, not one per line. Monospace + quiet ink so it reads as terminal
     echo of the off-screen reviewer, not app chrome. */
  .rb-preview {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    margin-top: 6px;
    /* Reserve --rb-pv-rows rows as a fixed flex-basis (stable height → one xterm refit),
       but flex-shrink:1 + min-height:0 let it give way FIRST when the banner's max-height
       cap bites in a short pane; flex-end + overflow:hidden then keep the newest line
       pinned at the bottom and clip the oldest off the top. */
    flex: 0 1 calc(var(--fs-meta) * 1.5 * var(--rb-pv-rows, 2));
    min-height: 0;
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-ink);
    font-variant-numeric: tabular-nums; /* the ticking timer must not shift its row */
  }
  .rb-pv-line {
    line-height: 1.5;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Older lines recede so the newest (bottom) reads as "happening now". */
  .rb-preview > .rb-pv-line {
    color: var(--color-faint);
  }
  /* Bottom row: the newest line ellipsizes, the timer keeps its width at the right edge. */
  .rb-pv-newest {
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
  .rb-pv-newest .rb-pv-line {
    min-width: 0;
  }
  .rb-pv-timer {
    flex-shrink: 0;
    line-height: 1.5;
    color: var(--color-muted);
  }
  .rb-pv-wait {
    line-height: 1.5;
    color: var(--color-muted);
    font-style: italic;
  }
  .rb-icon {
    color: var(--accent);
    font-size: var(--fs-base);
    line-height: 1;
  }
  /* Rotating gear — the "Shepherd is working" cue. Tinted to the tone accent
     (amber calm / warn escalated), echoing the amber REVIEWING pulse. Rotation
     reuses the shared icon-btn-spin keyframe (app.css), NOT the .spin class,
     whose reduced-motion rule (animation:none) would drop this state signal. */
  .rb-cog {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    color: var(--accent);
    animation: icon-btn-spin 2.4s linear infinite;
  }
  /* Functional indicator: under reduced-motion keep the rotation (it's what
     reads as "still working" here) but slow it way down instead of stopping
     it, per WCAG guidance that gentle, non-essential motion is fine. Needs
     the full shorthand + !important: app.css's global reduced-motion rule
     (`* { animation: none !important }`) otherwise wins over a bare
     animation-duration override and the gear goes fully static. */
  @media (prefers-reduced-motion: reduce) {
    .rb-cog {
      animation: icon-btn-spin 6s linear infinite !important;
    }
  }
  /* One deterministic-height line (min-width:0 so it can shrink inside .rb-head): it
     ellipsizes in a narrow pane rather than wrapping and pushing the head past the cap.
     The full text still reaches assistive tech via the banner's aria-live region. */
  .rb-text {
    display: block;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--color-ink-bright);
  }
  /* Tone → accent token. Calm/watch = amber (matches the REVIEWING dot); escalated =
     warn; pasted/released = green; nothing/awaiting-go = slate (done); error = red.
     Text reads --accent-ink (= --accent); the slate tones point it at --color-muted,
     since slate text is only 3.0:1 — slate stays on the border, wash and icons. */
  .review-banner[data-tone="calm"],
  .review-banner[data-tone="watch"] {
    --accent: var(--color-amber);
  }
  .review-banner[data-tone="escalated"] {
    --accent: var(--color-warn);
  }
  /* Held = "your turn, the review waits": a cool blue, distinct from the amber/orange warnings. */
  .review-banner[data-tone="held"] {
    --accent: var(--color-blue);
  }
  .review-banner[data-tone="cancelled"] {
    --accent: var(--status-done);
    --accent-ink: var(--color-muted);
  }
  .review-banner[data-tone="pasted"],
  .review-banner[data-tone="released"] {
    --accent: var(--color-green);
  }
  .review-banner[data-tone="nothing"],
  .review-banner[data-tone="awaiting-go"] {
    --accent: var(--status-done);
    --accent-ink: var(--color-muted);
  }
  .review-banner[data-tone="errored"] {
    --accent: var(--color-red);
  }
</style>
