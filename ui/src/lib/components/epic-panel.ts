import type { DrainRunSummary, DrainStatus, Epic, EpicChild, EpicRunEnd } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { formatReset } from "#lib/format.js";
import { epicTone, openBlockers } from "#lib/epic-tone.js";
import { childUnlocks } from "./epic-child";
import { bootstrapMissingText, holdCliLabel, holdNeedsLabel, pausedText } from "./queue-strip";

export function progress(children: Pick<EpicChild, "state">[]): {
  merged: number;
  total: number;
} {
  return {
    merged: children.filter((c) => c.state === "merged").length,
    total: children.length,
  };
}

/** Hold lines that only interpolate the drain's `detail` — kept out of {@link epicHoldLine}'s switch.
 *  #1757 `epic_base_unavailable`: `detail` is the integration branch, not a desig; self-heals when
 *  the forge recovers. `epic_unreadable`: the open-issue listing failed (e.g. a rate limit).
 *  #3105 `bootstrap_incomplete`: the repo is still in project bootstrap. #3101 base freshness:
 *  `detail` is the branch (stale/conflict) or the epic list (predecessor). #3452 spawn gates:
 *  `detail` is the profile (implied by the code), the CLI, or the target repo. */
const DETAIL_HOLD_LINES: Record<string, (detail: string) => string> = {
  epic_base_unavailable: (branch) => m.epic_hold_epic_base_unavailable({ branch }),
  epic_unreadable: () => m.epic_hold_epic_unreadable(),
  bootstrap_incomplete: (d) =>
    m.epic_hold_bootstrap_incomplete({ missing: bootstrapMissingText(d) }),
  epic_base_stale: (branch) => m.epic_hold_epic_base_stale({ branch }),
  epic_base_conflict: (branch) => m.epic_hold_epic_base_conflict({ branch }),
  epic_predecessor_unlanded: (epics) => m.epic_hold_epic_predecessor_unlanded({ epics }),
  sandbox_interactive: () => m.epic_hold_sandbox_interactive(),
  sandbox_provider_unconfined: (cli) =>
    m.epic_hold_sandbox_provider_unconfined({ cli: holdCliLabel(cli) }),
  sandbox_backend_unavailable: () => m.epic_hold_sandbox_backend_unavailable(),
  sandbox_egress_unavailable: () => m.epic_hold_sandbox_egress_unavailable(),
  target_repo_drain_off: (repo) => m.epic_hold_target_repo_drain_off({ repo }),
  machine_offline: (machine) => m.epic_hold_machine_offline({ machine }),
  machine_unfit: (machine) => m.epic_hold_machine_unfit({ machine }),
  no_suitable_machine: (needs) => m.epic_hold_no_suitable_machine({ needs: holdNeedsLabel(needs) }),
  machine_stacked: (machine) => m.epic_hold_machine_stacked({ machine }),
  epic_claim_orphaned: (num) => m.epic_hold_epic_claim_orphaned({ num }),
};

/**
 * Localized "why is this epic's train holding" line, or null when there's nothing to say
 * (not running, no drain, or the drain is actively spawning/retiring → `reason == null`).
 * The caller passes the repo's DrainStatus ONLY when it belongs to this epic
 * (`drain.epicParent === parent`); this helper does not re-check that.
 *
 * `empty` is the NORMAL serialized-progress state (a running child + its blocked dependents
 * yield no new candidate), so it is progress-aware: a still-in-flight child reads as
 * "waiting on in-flight children"; a genuinely idle-but-incomplete epic reads as
 * "nothing eligible". Repo-wide pauses (usage/credits) reuse the drain banner copy; the
 * trouble/cap/awaiting reasons get epic-framed copy that names the session desig.
 */
export function epicHoldLine(
  drain: DrainStatus | null | undefined,
  running: boolean,
  children: Pick<EpicChild, "state">[],
): string | null {
  if (!running || !drain || drain.reason == null) return null;
  const desig = drain.detail ?? "";
  const detailed = DETAIL_HOLD_LINES[drain.reason];
  if (detailed) return detailed(desig);
  switch (drain.reason) {
    case "blocked":
      return m.epic_hold_blocked({ desig });
    case "changes_requested":
      return m.epic_hold_changes({ desig });
    case "error":
      return m.epic_hold_error({ desig });
    case "usage":
    case "credits":
    case "memory_pressure":
      return pausedText(drain);
    case "cap":
      return m.epic_hold_cap({ inFlight: drain.inFlight, max: drain.max });
    case "awaiting_approval":
      return m.epic_hold_awaiting_approval({ num: desig });
    case "awaiting_signoff":
      return m.epic_hold_awaiting_signoff({ desig });
    case "empty":
      return children.some((c) => c.state === "running" || c.state === "in-review")
        ? m.epic_hold_waiting_inflight()
        : m.epic_hold_empty();
    case "disabled":
      return m.epic_hold_disabled();
    default:
      return null;
  }
}

// ── run-control region (#2620) ─────────────────────────────────────────────────────────────
// Pure derivations for the epic detail's "Abarbeitung" region, from the repo's live DrainStatus
// (its read-only `runSummary`, #2616) and the epic record. Only one epic leads a repo at a time;
// a superseded epic whose child is still in flight is "winding down"; epics queued behind the
// leader (#2624) are "queued" and start on their own, in order, once the leader completes.

export type EpicRole = "leading" | "winding" | "queued";

/** This epic's role in its repo's run, or null (idle / not in the run / no runSummary). */
export function epicRole(
  summary: DrainRunSummary | null | undefined,
  parent: number,
): EpicRole | null {
  if (!summary) return null;
  if (summary.leadingEpic === parent) return "leading";
  if (summary.windingDown.some((w) => w.epic === parent)) return "winding";
  return queuePosition(summary, parent) != null ? "queued" : null;
}

/** 1-based place of `parent` in the repo's epic queue, or null when it is not queued. */
export function queuePosition(
  summary: DrainRunSummary | null | undefined,
  parent: number,
): number | null {
  const i = summary?.queued?.indexOf(parent) ?? -1;
  return i < 0 ? null : i + 1;
}

/** The repo's run as the backlog list orders it: the leader, the epics winding down, then the
 *  queue head first. A winding-down epic queued again keeps its place in the queue. */
export function runOrder(summary: DrainRunSummary | null | undefined): number[] {
  if (!summary) return [];
  const queued = summary.queued ?? [];
  const winding = summary.windingDown.map((w) => w.epic).filter((e) => !queued.includes(e));
  const lead = summary.leadingEpic == null ? [] : [summary.leadingEpic];
  return [...new Set([...lead, ...winding, ...queued])];
}

/** The epic `parent` waits for: its predecessor in the queue, else the leader. For an epic not
 *  queued yet, where it would wait — behind the queue's tail, else the leader. */
export function queuedBehind(summary: DrainRunSummary, parent: number): number | null {
  const queued = summary.queued ?? [];
  const i = queued.indexOf(parent);
  const ahead = i < 0 ? queued : queued.slice(0, i);
  return ahead.at(-1) ?? summary.leadingEpic;
}

/** 1-based agent slot `issueNumber` holds (`index/max`), or null when no slot holds it. */
export function slotHeldBy(
  summary: DrainRunSummary | null | undefined,
  issueNumber: number,
): { index: number; max: number } | null {
  if (!summary) return null;
  const i = summary.slots.holders.findIndex((h) => h.issueNumber === issueNumber);
  return i < 0 ? null : { index: i + 1, max: summary.slots.max };
}

/** #4103: a standalone labeled issue the drain would start next, while every agent slot is taken. */
export function waitingForSlot(
  summary: DrainRunSummary | null | undefined,
  issueNumber: number,
): boolean {
  if (!summary?.standaloneNext?.includes(issueNumber)) return false;
  return summary.slots.used >= summary.slots.max;
}

export type EpicRunKind =
  | "winding"
  | "queued"
  | "paused"
  | "superseded"
  | "ended"
  | "idle"
  | "waiting_slot"
  | "awaiting_approval"
  | "halted"
  | "halted_sandbox"
  | "nothing"
  | "running";

/** Indicator tone: `run` = amber pulse (work happening / waiting its turn), `halt` = blocked
 *  red, `quiet` = muted (paused, not started, nothing eligible), `busy` = amber without pulse
 *  (every agent slot taken — the repo overview only). */
export type EpicRunTone = "run" | "halt" | "quiet" | "busy";

export interface EpicRunState {
  kind: EpicRunKind;
  tone: EpicRunTone;
  /** In-flight issue #s — the winding-down label names them. */
  inFlight: number[];
  /** Why a halted run holds (the former hold line); null for every other kind. */
  note: string | null;
  /** 1-based place in the repo's epic queue; null when not queued. */
  position: number | null;
}

const HALT_REASONS = new Set([
  "blocked",
  "changes_requested",
  "error",
  "usage",
  "credits",
  "memory_pressure",
  "epic_base_unavailable",
  "epic_base_stale",
  "epic_base_conflict",
  "epic_predecessor_unlanded",
  "epic_unreadable",
  "epic_claim_orphaned",
  "bootstrap_incomplete",
  "sandbox_interactive",
  "sandbox_provider_unconfined",
  "sandbox_backend_unavailable",
  "sandbox_egress_unavailable",
  "target_repo_drain_off",
  "machine_offline",
  "machine_unfit",
  "no_suitable_machine",
  "machine_stacked",
  "awaiting_signoff",
  "disabled",
]);

/** #3452 spawn gates the #3453 auto-fix model covers: the repo's sandbox, the epic's CLI or this
 *  host keeps the next child from starting unattended. The run reads "halted · sandbox". */
const SANDBOX_HALT_REASONS: ReadonlySet<string> = new Set([
  "sandbox_interactive",
  "sandbox_provider_unconfined",
  "sandbox_backend_unavailable",
  "sandbox_egress_unavailable",
]);

/** #3455: the epic the repo's drain holds at one of those gates, or null. Only the leading epic
 *  spawns, so a repo has at most one. */
export function sandboxHaltedEpic(drain: DrainStatus | null | undefined): number | null {
  if (drain?.epicParent == null || drain.reason == null) return null;
  return SANDBOX_HALT_REASONS.has(drain.reason) ? drain.epicParent : null;
}

/** The region's live state. `drain` is the REPO's status; its hold reason only counts while it
 *  belongs to this epic (`drain.epicParent === parent`), as for the former hold line. */
export function epicRunState(
  epic: Pick<Epic, "run" | "children" | "runEnd">,
  parent: number,
  drain: DrainStatus | null | undefined,
): EpicRunState {
  const summary = drain?.runSummary;
  const winding = summary?.windingDown.find((w) => w.epic === parent);
  const position = queuePosition(summary, parent);
  const base = { inFlight: winding?.inFlight ?? [], note: null, position };
  if (winding) return { ...base, kind: "winding", tone: "run" };
  if (position != null && epic.run.status === "idle")
    return { ...base, kind: "queued", tone: "quiet" };
  if (epic.run.status === "paused") return { ...base, kind: "paused", tone: "quiet" };
  if (epic.run.status !== "running")
    return { ...base, kind: stoppedKind(epic.runEnd), tone: "quiet" };
  const own = drain?.epicParent === parent ? drain : null;
  const reason = own?.reason ?? null;
  if (reason === "cap") return { ...base, kind: "waiting_slot", tone: "run" };
  if (reason === "awaiting_approval") return { ...base, kind: "awaiting_approval", tone: "run" };
  if (reason != null && HALT_REASONS.has(reason)) {
    return {
      ...base,
      kind: haltKind(reason),
      tone: "halt",
      note: epicHoldLine(own, true, epic.children),
    };
  }
  const inFlight = epic.children.some((c) => c.state === "running" || c.state === "in-review");
  if (reason === "empty" && !inFlight) return { ...base, kind: "nothing", tone: "quiet" };
  return { ...base, kind: "running", tone: "run" };
}

function haltKind(reason: string): "halted" | "halted_sandbox" {
  return SANDBOX_HALT_REASONS.has(reason) ? "halted_sandbox" : "halted";
}

// ── repo overview run state (#2639) ────────────────────────────────────────────────────────

/** Shape of the repo overview's state dot: hollow ring, filled, or half-filled. */
export type RunDot = "ring" | "filled" | "half";

export type OverviewRunKind = "idle" | "leading" | "saturated" | "winding";

export interface OverviewRunState {
  kind: OverviewRunKind;
  tone: EpicRunTone;
  dot: RunDot;
}

/** The repo overview's run indicator. `leaderRun` is the leading epic's {@link epicRunState},
 *  null while its record loads or when no epic leads. A winding-down epic with no leader also
 *  reads as winding; slot work without a leader (or a landing repair) reads as leading. */
export function overviewRunState(
  summary: DrainRunSummary | null | undefined,
  leaderRun: Pick<EpicRunState, "kind" | "tone"> | null,
): OverviewRunState {
  const leads = summary?.leadingEpic != null;
  const used = summary?.slots.used ?? 0;
  const max = summary?.slots.max ?? 0;
  const windingAlone = !leads && (summary?.windingDown.length ?? 0) > 0;
  // Precedence winding > saturated > leading > idle: the more specific state wins the dot.
  if (leaderRun?.kind === "winding" || windingAlone)
    return { kind: "winding", tone: "run", dot: "half" };
  // A halted leader keeps its red even with every slot taken.
  if (max > 0 && used >= max)
    return { kind: "saturated", tone: leaderRun?.tone === "halt" ? "halt" : "busy", dot: "filled" };
  if (leads) return { kind: "leading", tone: leaderRun?.tone ?? "run", dot: "filled" };
  if (used > 0 || summary?.landingRepairs?.length)
    return { kind: "leading", tone: "run", dot: "filled" };
  return { kind: "idle", tone: "quiet", dot: "ring" };
}

/** #3101: the operator actions on THIS running epic's base hold — `resolve` (dispatch a rework
 *  agent) only for a conflict, `override` names what "continue anyway" lifts. Null without one. */
export function epicBaseActions(
  epic: Pick<Epic, "run">,
  parent: number,
  drain: DrainStatus | null | undefined,
): { resolve: boolean; override: "base" | "predecessor" } | null {
  if (epic.run.status !== "running" || drain?.epicParent !== parent) return null;
  switch (drain.reason) {
    case "epic_base_conflict":
      return { resolve: true, override: "base" };
    case "epic_base_stale":
      return { resolve: false, override: "base" };
    case "epic_predecessor_unlanded":
      return { resolve: false, override: "predecessor" };
    default:
      return null;
  }
}

/** The epic detail's usage-ceiling control: `offer` lifting it while the running run halts on the
 *  ceiling, `active` while the run carries the override, else null. Only a running run can carry
 *  it — the server clears it whenever the run leaves running. */
export function usageOverride(
  epic: Pick<Epic, "run">,
  parent: number,
  drain: DrainStatus | null | undefined,
): "offer" | "active" | null {
  if (epic.run.status !== "running") return null;
  if (epic.run.ignoreUsageCeiling) return "active";
  return drain?.epicParent === parent && drain.reason === "usage" ? "offer" : null;
}

/** A run that was ended or superseded says so until it leads again, not "not started". */
function stoppedKind(runEnd: EpicRunEnd | undefined): "ended" | "superseded" | "idle" {
  const cause = runEnd?.cause;
  return cause === "ended" || cause === "superseded" ? cause : "idle";
}

/** Localized label of the run state; `inflight` names the in-flight issues a winding-down
 *  epic still finishes, `position` a queued epic's place in the queue. */
export function epicRunStateLabel(
  kind: EpicRunKind,
  inflight: string,
  position: number | null = null,
): string {
  const labels: Record<EpicRunKind, () => string> = {
    winding: () => m.epic_run_state_winding({ inflight }),
    queued: () => m.epic_run_state_queued({ position: position ?? 1 }),
    paused: m.epic_run_state_paused,
    superseded: m.epic_run_state_superseded,
    ended: m.epic_run_state_ended,
    idle: m.epic_run_state_idle,
    waiting_slot: m.epic_run_state_waiting_slot,
    awaiting_approval: m.epic_run_state_awaiting_approval,
    halted: m.epic_run_state_halted,
    halted_sandbox: m.epic_run_state_halted_sandbox,
    nothing: m.epic_run_state_nothing,
    running: m.epic_run_state_running,
  };
  return labels[kind]();
}

/** Why an epic that does not lead is not running: what stopped it (`runEnd`) and who leads now.
 *  `leader` is the repo's leading epic when it is another one, else null — the host links it.
 *  `now` only decides whether the time reads "23:41" (today) or "4.10. 23:41". */
export function epicRunWhy(
  runEnd: EpicRunEnd | undefined,
  leader: number | null,
  now: number,
): string[] {
  const leaderLine =
    leader != null ? m.epic_run_winding_leader({ leader }) : m.epic_run_no_leader();
  const when = runEnd ? formatReset(runEnd.at, now, { withTime: true }) : "";
  const successor = runEnd?.cause === "superseded" ? runEnd.successor : null;
  let lines: string[];
  if (runEnd?.cause === "ended") lines = [m.epic_run_why_ended({ when }), leaderLine];
  else if (successor == null)
    return [leaderLine]; // nothing recorded, or completed
  else if (successor === leader) lines = [m.epic_run_why_superseded_leads({ successor, when })];
  else lines = [m.epic_run_why_superseded({ successor, when }), leaderLine];
  if (runEnd?.via) lines.push(m.epic_run_why_via({ name: runEnd.via }));
  return lines;
}

export type SlotHolder = DrainRunSummary["slots"]["holders"][number];

/** When the leading epic's next task starts. `halted`: not until the run's hold is cleared. */
export type NextNote = "after_slot" | "approval" | "resume" | "halted" | "soon";

export type EpicRunSteps =
  | {
      kind: "leading";
      slots: { used: number; max: number };
      /** The leading epic (this one) — a holder of any other epic is winding down. */
      leader: number;
      now: SlotHolder[];
      /** `runSummary.next[0]`; null when nothing is startable. */
      next: number | null;
      nextNote: NextNote;
      /** The holder whose finish frees the slot `next` waits for (`after_slot` only). */
      freedBy: SlotHolder | null;
      /** With nothing startable: the first child whose open blockers are all in flight, and those
       *  blockers. Null while there is a `next`, or when no child is that close. */
      upcoming: { issue: number; waitsOn: number[] } | null;
      /** Open children directly blocked by `next`, or by `upcoming` in its place. */
      after: number[];
      /** How many of `after` become startable once that one lands (no other open blocker). */
      parallel: number;
    }
  | {
      kind: "winding";
      slots: { used: number; max: number };
      /** This epic's own in-flight holders. */
      now: SlotHolder[];
      /** Unstarted children (ready/blocked) the superseded epic leaves behind. */
      leftBehind: number;
      /** Who gets the slot next: the leading epic's `next[0]`. */
      handover: { issue: number; epic: number | null } | null;
      leader: number | null;
    };

/** The steps behind Now: what comes up when nothing is startable (`head` null), what the next
 *  child frees, and how many of those become startable at once. */
function whatFollows(
  children: readonly EpicChild[],
  head: number | null,
  afterHead: number[],
): Pick<Extract<EpicRunSteps, { kind: "leading" }>, "upcoming" | "after" | "parallel"> {
  const nextUp = head == null ? children.find((c) => epicTone(c, children) === "next") : undefined;
  if (nextUp) {
    const { unlocks, parallel } = childUnlocks(nextUp, children);
    const upcoming = { issue: nextUp.number, waitsOn: openBlockers(nextUp, children) };
    return { upcoming, after: unlocks, parallel };
  }
  const merged = new Set(children.filter((c) => c.state === "merged").map((c) => c.number));
  const parallel = afterHead.filter((n) => {
    const child = children.find((c) => c.number === n);
    return !!child && child.blockedBy.every((b) => b === head || merged.has(b));
  }).length;
  return { upcoming: null, after: afterHead, parallel };
}

/** The Now → Next → After steps, for a leading or winding-down epic; null otherwise. */
export function epicRunSteps(
  epic: Pick<Epic, "run" | "children">,
  parent: number,
  drain: DrainStatus | null | undefined,
): EpicRunSteps | null {
  const summary = drain?.runSummary;
  const role = epicRole(summary, parent);
  if (!summary || !role || role === "queued") return null;
  const slots = { used: summary.slots.used, max: summary.slots.max };
  const head = summary.next[0] ?? null;
  if (role === "winding") {
    return {
      kind: "winding",
      slots,
      now: summary.slots.holders.filter((h) => h.epicParent === parent),
      leftBehind: epic.children.filter((c) => c.state === "ready" || c.state === "blocked").length,
      handover: head == null ? null : { issue: head, epic: summary.leadingEpic },
      leader: summary.leadingEpic,
    };
  }
  const full = slots.used >= slots.max;
  const reason = drain?.epicParent === parent ? drain.reason : null;
  let nextNote: NextNote = "soon";
  if (epic.run.status === "paused") nextNote = "resume";
  else if (reason != null && HALT_REASONS.has(reason)) nextNote = "halted";
  else if (reason === "awaiting_approval") nextNote = "approval";
  else if (full) nextNote = "after_slot";
  return {
    kind: "leading",
    slots,
    leader: parent,
    now: summary.slots.holders,
    next: head,
    nextNote,
    freedBy: nextNote === "after_slot" ? (summary.slots.holders[0] ?? null) : null,
    ...whatFollows(epic.children, head, summary.after),
  };
}

// ── supersede confirmation (#2623) ──────────────────────────────────────────────────────────
// What starting another epic does to the one that leads now: it winds down — its in-flight
// children finish (holding their slots), its unstarted ones stay behind.

export interface SupersedeImpact {
  /** The leader's merged/total; null until its record is loaded. */
  progress: { merged: number; total: number } | null;
  /** The leader's slot holders, with the 1-based slot each holds. */
  holders: { issue: number; index: number; max: number }[];
  /** The leader's unstarted children (ready/blocked); null until its record is loaded. */
  leftBehind: number[] | null;
}

export function supersedeImpact(
  leader: number,
  leaderEpic: Pick<Epic, "children"> | null,
  summary: DrainRunSummary,
): SupersedeImpact {
  const holders: SupersedeImpact["holders"] = [];
  summary.slots.holders.forEach((h, i) => {
    if (h.epicParent === leader && h.issueNumber != null) {
      holders.push({ issue: h.issueNumber, index: i + 1, max: summary.slots.max });
    }
  });
  return {
    progress: leaderEpic ? progress(leaderEpic.children) : null,
    holders,
    leftBehind: leaderEpic
      ? leaderEpic.children
          .filter((c) => c.state === "ready" || c.state === "blocked")
          .map((c) => c.number)
      : null,
  };
}
