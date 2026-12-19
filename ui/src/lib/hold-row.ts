import { m } from "#lib/paraglide/messages.js";
import { holdLine } from "#lib/hold.js";
import { planGateChip, type PlanGateChip } from "#lib/components/plan-gate-badge.js";
import { planQuestionsUnanswered } from "#lib/tab-signal.svelte.js";
import type { HoldReason, PlanGate, Session } from "#lib/types.js";

/** The fifteen mutually-exclusive presentations a plan-gate row can take. One classifier
 *  decides the state; LINE and ACTION are total maps over it, so the subline can never
 *  contradict the button beside it. */
export type RowState =
  | "passthrough"
  | "dismissed"
  | "reviewing"
  | "revising"
  | "quota"
  | "error"
  | "question"
  | "awaiting-rereview"
  | "ready"
  | "none"
  | "server-answer"
  | "ci-retry"
  | "login"
  | "gh-grant"
  | "epic-start";

export interface HoldAction {
  kind:
    | "go"
    | "rereview"
    | "resume"
    | "answer"
    | "reply"
    | "retry-ci"
    | "browser"
    | "epic-start"
    | "gh-grant";
  label: string;
  title: string;
}

export interface RowHold {
  state: RowState;
  line: string | null;
  action: HoldAction | null;
}

/** Plan-domain hold codes — the ONLY server holds this module is allowed to reinterpret.
 *  Any other code passes through untouched (R3). */
const PLAN_DOMAIN = new Set<HoldReason["code"]>(["plan-rework", "quota-plan", "plan-question"]);

/** Non-plan server holds that get an inline "Answer" CTA (opens the session so the operator
 *  can reply). These occur OUTSIDE the plan phase, so this is handled in R1's non-planning arm
 *  — the plan-phase rules R2–R12 are unaffected. */
const ANSWERABLE = new Set<HoldReason["code"]>(["autopilot-paused", "blocked-yes-no"]);

/** True when a server hold is a `ci-red` carrying its PR number — the only shape the "Retry CI"
 *  CTA can act on (the endpoint resolves the PR head's latest failed run). Also a non-plan hold,
 *  handled in R1's non-planning arm. #1629 */
function isRetryableCiRed(h: HoldReason | undefined): boolean {
  return h?.code === "ci-red" && h.params?.pr != null;
}

/** True when a server hold is an `epic-run-stopped` naming its epic — the "Start/Resume epic" CTA
 *  needs the epic to PUT (#2735). A non-plan hold, handled in R1's non-planning arm. */
function isEpicStartable(h: HoldReason | undefined): boolean {
  return h?.code === "epic-run-stopped" && h.params?.epic != null;
}

/** The epic the "Start/Resume epic" CTA runs: the paused leader when one leads (resuming it
 *  integrates every epic's children), else the child's own epic. */
export function epicStartTarget(h: HoldReason): number | null {
  return h.params?.leadEpic ?? h.params?.epic ?? null;
}

/** True when the agent is waiting on a Handoff Login (#2882) — offered in ANY phase, since the
 *  agent is blocked on the operator either way. */
function isLoginRequest(h: HoldReason | undefined): boolean {
  return h?.code === "login-request";
}

/** One ordered classifier, first match wins. Reads only `session` (synchronous with the
 *  row) + `gate`/`serverHold` (both async — a missing `gate` degrades to passthrough/none,
 *  never a wrong line). Exported so tests can assert the branch taken. */
export function rowState(
  session: Session,
  gate: PlanGate | undefined,
  planReviewing: boolean,
  serverHold: HoldReason | undefined,
  // Callers that already computed the chip (rowHold) pass it in to avoid recomputing the
  // identical pure value; direct callers (tests) omit it and it's derived here.
  chip: PlanGateChip = planGateChip(session, gate, planReviewing, { allowView: false }),
): RowState {
  const running = session.status === "running";
  const parked = session.status === "idle" || session.status === "done";
  const atCap = chip.kind === "changes" && chip.round >= chip.cap;

  if (isLoginRequest(serverHold)) return "login"; // R0 — any phase → Open browser CTA (#2882)
  if (serverHold?.code === "gh-permission-request") return "gh-grant"; // R0b — any phase (#4119)
  if (session.planPhase !== "planning") return nonPlanningState(serverHold); // R1, R1a–R1c
  if (
    session.status === "blocked" ||
    session.haltReason != null ||
    (session.autopilotPaused && session.autopilotQuestion != null)
  )
    return "passthrough"; // R2 — mirrors blocked-decision's predicate; always-fresh session fields
  if (serverHold && !PLAN_DOMAIN.has(serverHold.code)) return "passthrough"; // R3
  if (gate?.dismissed) return "dismissed"; // R4
  if (chip.kind === "reviewing") return "reviewing"; // R5
  if (chip.kind === "changes" && running) return "revising"; // R6
  if (atCap) return "quota"; // R7 (atCap ⟹ chip changes)
  if (chip.kind === "error") return "error"; // R8
  if (planQuestionsUnanswered(gate) && parked) return "question"; // R9
  if (chip.kind === "changes") return "awaiting-rereview"; // R10
  if (chip.kind === "ready" && parked) return "ready"; // R11
  return "none"; // R12
}

/** R1's non-planning arm, in precedence order: the server hold passes through unless it carries a
 *  one-click CTA. */
function nonPlanningState(serverHold: HoldReason | undefined): RowState {
  if (isRetryableCiRed(serverHold)) return "ci-retry"; // R1b — ci-red with a PR → Retry CI CTA
  if (isEpicStartable(serverHold)) return "epic-start"; // R1c — epic run stopped → Start/Resume
  if (serverHold && ANSWERABLE.has(serverHold.code)) return "server-answer"; // R1a
  return "passthrough"; // R1
}

interface Ctx {
  gate: PlanGate | undefined;
  chip: PlanGateChip;
  serverHold: HoldReason | undefined;
}

const serverLine = ({ serverHold }: Ctx): string | null =>
  serverHold ? holdLine(serverHold) : null;

/** round/cap off the `changes` chip (which copies gate.round/gate.cap); 0/0 otherwise. */
function counter(chip: PlanGateChip): { round: number; cap: number } {
  return chip.kind === "changes" ? { round: chip.round, cap: chip.cap } : { round: 0, cap: 0 };
}

/** A state authors its own line ONLY when it replaces the server's; otherwise it keeps
 *  holdLine(serverHold) so the row never blanks a line `/why` renders today. */
const LINE: Record<RowState, (ctx: Ctx) => string | null> = {
  passthrough: serverLine,
  dismissed: serverLine,
  none: serverLine,
  "server-answer": serverLine,
  "ci-retry": serverLine,
  login: serverLine,
  "gh-grant": serverLine,
  "epic-start": serverLine,
  reviewing: ({ gate }) => {
    const n = gate?.findings?.length ?? 0;
    return n > 0 ? m.hold_reviewing_findings({ count: n }) : m.hold_reviewing_plain();
  },
  revising: ({ chip }) => {
    const { round, cap } = counter(chip);
    return round > 0 ? m.hold_revising_round({ round, cap }) : m.hold_revising();
  },
  quota: ({ serverHold }) =>
    serverHold?.code === "quota-plan" ? holdLine(serverHold) : m.hold_quota_plan(),
  error: () => m.hold_error(),
  question: () => m.hold_plan_question(),
  "awaiting-rereview": ({ chip }) => {
    const { round, cap } = counter(chip);
    return m.hold_awaiting_rereview({ round, cap });
  },
  ready: () => m.hold_ready(),
};

const go = (): HoldAction => ({ kind: "go", label: m.hold_cta_go(), title: m.hold_cta_go_title() });
const rereview = (): HoldAction => ({
  kind: "rereview",
  label: m.hold_cta_rereview(),
  title: m.hold_cta_rereview_title(),
});
const resume = (): HoldAction => ({
  kind: "resume",
  label: m.hold_cta_resume(),
  title: m.hold_cta_resume_title(),
});
const answer = (): HoldAction => ({
  kind: "answer",
  label: m.hold_cta_answer(),
  title: m.hold_cta_answer_title(),
});
const reply = (): HoldAction => ({
  kind: "reply",
  label: m.hold_cta_answer(),
  title: m.hold_cta_answer_reply_title(),
});
const retryCi = (): HoldAction => ({
  kind: "retry-ci",
  label: m.hold_cta_retry_ci(),
  title: m.hold_cta_retry_ci_title(),
});

const openBrowser = (): HoldAction => ({
  kind: "browser",
  label: m.hold_cta_open_browser(),
  title: m.hold_cta_open_browser_title(),
});

const ghGrant = (): HoldAction => ({
  kind: "gh-grant",
  label: m.gh_request_grant(),
  title: m.hold_cta_gh_grant_title(),
});

const epicStart = ({ serverHold }: Ctx): HoldAction | null => {
  const epic = serverHold ? epicStartTarget(serverHold) : null;
  if (epic == null) return null;
  return serverHold?.params?.leadEpic != null
    ? {
        kind: "epic-start",
        label: m.hold_cta_epic_resume(),
        title: m.hold_cta_epic_resume_title({ epic }),
      }
    : {
        kind: "epic-start",
        label: m.hold_cta_epic_start(),
        title: m.hold_cta_epic_start_title({ epic }),
      };
};

const ACTION: Record<RowState, (ctx: Ctx) => HoldAction | null> = {
  passthrough: () => null,
  dismissed: () => null,
  reviewing: () => null,
  revising: () => null,
  none: () => null,
  quota: resume,
  error: rereview,
  question: answer,
  "awaiting-rereview": rereview,
  ready: go,
  "server-answer": reply,
  "ci-retry": retryCi,
  login: openBrowser,
  "gh-grant": ghGrant,
  "epic-start": epicStart,
};

/** Classify the row, then read its line and action off the two total maps. */
export function rowHold(
  session: Session,
  gate: PlanGate | undefined,
  planReviewing: boolean,
  serverHold: HoldReason | undefined,
): RowHold {
  const chip = planGateChip(session, gate, planReviewing, { allowView: false });
  const state = rowState(session, gate, planReviewing, serverHold, chip);
  const ctx: Ctx = { gate, chip, serverHold };
  return { state, line: LINE[state](ctx), action: ACTION[state](ctx) };
}
