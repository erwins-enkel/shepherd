<script lang="ts">
  import "./rail-action.css";
  import { reviewPlan, isPlanReviewError, planReviewStarted } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { m } from "#lib/paraglide/messages.js";
  import { planGates as localGates } from "#lib/reviews.svelte.js";
  import { remotePlanContext } from "#lib/remote-plan.svelte.js";
  import { canTriggerPlanReview } from "../plan-gate-badge";
  import type { Session } from "#lib/types.js";

  const remotePlan = remotePlanContext();
  const planGates = remotePlan?.gates ?? localGates;
  let {
    sessionId,
    planPhase,
    armed = $bindable(null),
    arm,
  }: {
    sessionId: string;
    planPhase: Session["planPhase"];
    armed?: "redeploy" | "review-plan" | null;
    arm?: (which: "review-plan") => boolean;
  } = $props();

  $effect(() => {
    if (arm || armed !== "review-plan") return;
    const timeout = setTimeout(() => (armed = null), 3000);
    return () => clearTimeout(timeout);
  });
  // Bridge the gap between the review-plan HTTP reply and the WS plangate-reviewing
  // flag so the button's reviewing state doesn't blink back to idle. Held until the
  // reviewing flag is observed, with a backstop timeout so a lost event can't wedge it.
  let awaitingPlanReview = $state(false);
  $effect(() => {
    void sessionId;
    awaitingPlanReview = false;
  });
  // A real WS reviewing run supersedes the bridge.
  $effect(() => {
    if (planGates.isReviewing(sessionId)) awaitingPlanReview = false;
  });
  // Backstop: never wedge the indicator if the reviewing event never arrives.
  $effect(() => {
    if (!awaitingPlanReview) return;
    const t = setTimeout(() => (awaitingPlanReview = false), 4000);
    return () => clearTimeout(t);
  });

  const planReviewing = $derived(planGates.isReviewing(sessionId) || awaitingPlanReview);
  // Only an UNEDITED `approved` gate is a genuine block: `force` re-reviews an unchanged/at-cap
  // plan, and since #2224 an edited approved one too, so that is the sole state a click dead
  // no-ops. Pass GitRail's own `planReviewing` (store flag ∪ the 4 s optimistic bridge) so the
  // block can't re-enable mid-bridge.
  // (The "reviewing" case is already covered by the button's `disabled={planReviewing}` busy state.)
  const planReviewBlock = $derived(
    canTriggerPlanReview({ planPhase }, planGates.map[sessionId], planReviewing),
  );
  const planReviewBlockedReason = $derived(
    planReviewBlock === "approved" ? m.gitrail_review_plan_approved() : null,
  );
  // If the control becomes blocked while its 3 s confirm latch is armed, drop the latch so it
  // can't linger on an inert button.
  $effect(() => {
    if (planReviewBlockedReason && armed === "review-plan") armed = null;
  });
  const planReviewLabel = $derived(
    armed === "review-plan"
      ? m.gitrail_confirm_review()
      : planReviewing
        ? m.gitrail_reviewing_plan()
        : planGates.map[sessionId]
          ? m.gitrail_rereview_plan()
          : m.gitrail_review_plan(),
  );

  function confirmReview() {
    if (arm) return arm("review-plan");
    if (!armed) {
      armed = "review-plan";
      return false;
    }
    armed = null;
    return true;
  }

  async function doReviewPlan() {
    if (planReviewing || !confirmReview()) return; // already in flight — consider() would skip
    const id = sessionId;
    try {
      const status = await reviewPlan(id, ...(remotePlan ? [remotePlan] : []));
      if (sessionId !== id) return;
      // started (either flavour) → bridge to the WS reviewing flag (the indicator is the feedback).
      // "started-at-cap" additionally warns that findings won't be re-sent — the run is real, but the
      // rework budget is spent, so Resume is the affordance that delivers (#1759).
      // "skipped" while NOT already reviewing → transient note. Any error-* → 12s failure toast.
      if (planReviewStarted(status)) {
        awaitingPlanReview = true;
        if (status === "started-at-cap")
          // 12s + hover-pause (alert), not the 4s notice tier: this warns that the run the
          // operator just paid for will not deliver its findings. Keyed so repeat clicks replace.
          toasts.info(m.plangate_review_at_cap(), {
            alert: true,
            key: `review-plan-at-cap:${sessionId}`,
          });
      } else if (status === "plan-unavailable" && !planGates.isReviewing(sessionId))
        toasts.info(m.gitrail_review_plan_unavailable());
      else if (status === "skipped" && !planGates.isReviewing(sessionId))
        toasts.info(m.gitrail_review_plan_skipped());
      else if (isPlanReviewError(status))
        toasts.info(m.gitrail_review_plan_failed(), {
          alert: true,
          key: `review-plan:${sessionId}`,
        });
    } catch {
      if (sessionId !== id) return;
      toasts.info(m.gitrail_review_plan_failed(), {
        alert: true,
        key: `review-plan:${sessionId}`,
      });
    }
  }
</script>

<button
  class={["gbtn rail-action", { armed: armed === "review-plan" && !planReviewBlockedReason }]}
  type="button"
  disabled={planReviewing}
  aria-disabled={planReviewBlockedReason ? "true" : undefined}
  title={planReviewBlockedReason ?? undefined}
  aria-label={planReviewBlockedReason
    ? `${planReviewLabel} — ${planReviewBlockedReason}`
    : undefined}
  onclick={() => {
    if (planReviewBlockedReason) return;
    doReviewPlan();
  }}
>
  {planReviewLabel}
</button>

<style>
  /* Inert (not busy) — kept focusable so the reason in `title`/aria-label is reachable
     by keyboard, unlike bare `disabled`. */
  .gbtn[aria-disabled="true"] {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .gbtn[aria-disabled="true"]:hover {
    border-color: var(--color-line);
    color: var(--color-muted);
    background: transparent;
  }
</style>
