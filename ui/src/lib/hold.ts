import { m } from "#lib/paraglide/messages.js";
import type { HoldCode, HoldReason, MergeWaitCode } from "./types";

/** The reason clause per operator-owned merge-train wait code — the auto-merge strip's own copy,
 *  so the hold row and the terminal strip say the same thing (#3832). */
const AUTOMERGE_REASON: Partial<Record<MergeWaitCode, () => string>> = {
  checks_absent: m.automergebanner_checks_absent,
  no_ci: m.automergebanner_no_ci,
  protection_blocked: m.automergebanner_protection_blocked,
  approval_pending: m.automergebanner_approval_pending,
  critic_error: m.automergebanner_critic_error,
  merge_backoff: m.automergebanner_merge_backoff,
  stacked: m.automergebanner_stacked,
  migrations: m.automergebanner_migrations,
  protected_paths: m.automergebanner_protected_paths,
  signoff: m.automergebanner_signoff,
  steward_behind: m.automergebanner_steward_behind,
};

function automergeHeldLine(code: MergeWaitCode | undefined): string {
  const reason = code ? AUTOMERGE_REASON[code] : undefined;
  return reason ? m.hold_automerge_held({ reason: reason() }) : m.hold_automerge_held_generic();
}

const HOLD_LINE: Record<HoldCode, (hold: HoldReason) => string> = {
  "halted-error": () => m.hold_halted_error(),
  "halted-usage": ({ params: p = {} }) => {
    if (p.resetAt != null) {
      const time = new Date(p.resetAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
      return m.hold_halted_usage({ time });
    }
    return m.hold_halted_usage_pending();
  },
  "autopilot-paused": ({ params: p = {} }) => {
    if (p.question?.trim()) return p.question.trim();
    return m.hold_autopilot_paused();
  },
  "blocked-menu": () => m.hold_blocked_menu(),
  "blocked-yes-no": () => m.hold_blocked_yes_no(),
  "blocked-awaiting-input": () => m.hold_blocked_awaiting_input(),
  "blocked-stall": () => m.hold_blocked_stall(),
  "blocked-generic": () => m.hold_blocked_generic(),
  "quota-rework": () => m.hold_quota_rework(),
  "quota-review": () => m.hold_quota_review(),
  "quota-error": () => m.hold_quota_error(),
  "quota-plan": () => m.hold_quota_plan(),
  "plan-rework": ({ params: p = {} }) =>
    m.hold_plan_rework({ round: p.round ?? 0, cap: p.cap ?? 0 }),
  "plan-question": () => m.hold_plan_question(),
  "critic-rework": ({ params: p = {} }) => m.hold_critic_rework({ findings: p.findings ?? 0 }),
  "ci-red": () => m.hold_ci_red(),
  "pr-conflict": () => m.hold_pr_conflict(),
  "awaiting-merge": () => m.hold_awaiting_merge(),
  "train-error": () => m.hold_train_error(),
  stalled: () => m.hold_stalled(),
  "recap-attention": () => m.hold_recap_attention(),
  "misrouted-target": ({ params: p = {} }) => m.hold_misrouted_target({ target: p.target ?? "" }),
  "epic-run-stopped": ({ params: p = {} }) => m.hold_epic_run_stopped({ epic: p.epic ?? 0 }),
  "automerge-held": ({ params: p = {} }) => automergeHeldLine(p.waitCode),
  merging: () => m.hold_merging(),
  "merge-rebasing": ({ params: p = {} }) =>
    m.hold_merge_rebasing({ rebaseCount: p.rebaseCount ?? 0 }),
  "ready-merge": () => m.hold_ready_merge(),
  "manual-steps": ({ params: p = {} }) => m.hold_manual_steps({ steps: p.steps ?? 1 }),
  "login-request": ({ params: p = {} }) =>
    p.host ? m.hold_login_request({ host: p.host }) : m.hold_login_request_generic(),
  "gh-permission-request": ({ params: p = {} }) =>
    m.hold_gh_permission_request({ permission: p.permission ?? "workflows" }),
  "shared-repo-request": ({ params: p = {} }) =>
    p.access === "create_issues"
      ? m.hold_shared_repo_request_issues({ repo: p.repo ?? "?" })
      : p.repo
        ? m.hold_shared_repo_request({ repo: p.repo })
        : m.hold_shared_repo_request_generic(),
};

/** Return a localized one-line description for a hold reason. Used by Task-7 components. */
export function holdLine(hold: HoldReason): string {
  return HOLD_LINE[hold.code](hold);
}

/** Does this hold mean the agent has stopped and awaits a DIRECT operator action?
 *  Drives the card-level attention wash (UnitRow `.awaits-operator` + --wash-attention).
 *
 *  This is a VISUAL, agency-based classification — deliberately its OWN set, NOT the
 *  behavioral "needs you" the rest of the app already defines differently:
 *    - nextNeedsYou / CommandBar / common_needs_you → only `status === "blocked"`
 *    - tab-signal.svelte.ts                          → blocked · ci-red · ready-to-merge
 *    - Ready lens (shownSessions "ready")            → idle · blocked · done
 *  and NOT the server's SIGNAL_TIER (src/attention-core.ts), which ranks by
 *  URGENCY (e.g. critic-rework Tier 1, ready-merge Tier 3), not agency. The wash is
 *  "rein visuell" and must not drift into any of those behavioral paths.
 *
 *  Excluded on purpose:
 *    - ci-red / train-error / halted-usage: non-agent FAILURE / external limit — the
 *      design system reserves a wash for blocked-AGENT state; failures get a subordinate
 *      red chip, never a wash (DESIGN.md "Neither carries a halo, pulse, or wash").
 *    - blocked-stall / stalled / recap-attention: uncertain heuristic / advisory nudge,
 *      not a proven operator block.
 *    - quota-*: limit-exhaustion; still carries the loud red "!" pip on its own.
 *    - critic-rework / merging / merge-rebasing / awaiting-merge: autonomous or handed off.
 *    - ready-merge: a green ✓ actionable-complete state (also guarded by !readyToMerge at
 *      the callsite) — a red wash under green would break the Four-Light Rule.
 *
 *  Exhaustive Record so a newly-added HoldCode fails to compile until it is classified. */
const HOLD_AWAITS_OPERATOR: Record<HoldCode, boolean> = {
  "halted-error": true,
  "autopilot-paused": true,
  "blocked-menu": true,
  "blocked-yes-no": true,
  "blocked-awaiting-input": true,
  "blocked-generic": true,
  "plan-rework": true,
  "plan-question": true,
  "manual-steps": true,
  "automerge-held": true,
  "login-request": true,
  "gh-permission-request": true,
  "shared-repo-request": true,
  "misrouted-target": true,
  "blocked-stall": false,
  "quota-rework": false,
  "quota-review": false,
  "quota-error": false,
  "quota-plan": false,
  "critic-rework": false,
  "epic-run-stopped": false,
  "ci-red": false,
  "pr-conflict": false,
  "awaiting-merge": false,
  "train-error": false,
  stalled: false,
  "recap-attention": false,
  merging: false,
  "merge-rebasing": false,
  "ready-merge": false,
  "halted-usage": false,
};

/** See HOLD_AWAITS_OPERATOR — the card-attention-wash predicate. */
export function holdAwaitsOperator(hold: HoldReason): boolean {
  return HOLD_AWAITS_OPERATOR[hold.code];
}

/** The agent waits on the operator INSIDE a long-polling tool call (Login Request #2882, gh
 *  permission request #4119, shared-repo request): herdr still reports it running, yet it is the operator's turn. The
 *  Herd row shows these as blocked so they don't read as working. */
export function holdIsOperatorRequest(hold: HoldReason): boolean {
  return (
    hold.code === "login-request" ||
    hold.code === "gh-permission-request" ||
    hold.code === "shared-repo-request"
  );
}
