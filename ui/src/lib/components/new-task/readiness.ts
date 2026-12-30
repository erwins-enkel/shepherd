import type { AgentProvider } from "#lib/types.js";

export type ReadinessBlocker =
  | "choosing_machine"
  | "no_machine"
  | "empty_prompt"
  | "no_predecessor"
  | "no_repo"
  | "base_missing"
  | "repairing"
  | "uploading"
  | "submitting"
  | "requirements_pending"
  | "requirements_unclear";

export type ReadinessAdvisory = "checking" | "diverged" | "behind" | "hold_likely";

export interface ReadinessInput {
  choosingMachine?: boolean;
  noMachine?: boolean;
  promptEmpty: boolean;
  /** "After a task merges" is chosen but no task is. */
  noPredecessor?: boolean;
  /** Repo-aware: true only while the attached issue still belongs to the selected repo
   *  (`issueRef != null && repoPath === attachedRepoPath`). */
  issueSeeded: boolean;
  repoResolved: boolean;
  baseMissing: boolean;
  repairing: boolean;
  uploading: boolean;
  submitting: boolean;
  upstreamLoading: boolean;
  upstream: { diverged: boolean; behind: number } | null;
  holdLikely: boolean;
  provider: AgentProvider;
  /** The task's requirements are still being read from its description (#2773): what it calls
   *  for decides where it runs, so it does not start before the answer. */
  requirementsPending: boolean;
  /** The description was unclear: the operator answers the question first (#2773). */
  requirementsUnclear: boolean;
}

export interface Readiness {
  canSubmit: boolean;
  blocker: ReadinessBlocker | null;
  advisories: ReadinessAdvisory[];
}

/**
 * Presentation-layer restatement of the modal's submit conditions — the footer readiness
 * line and CTA disabled-state derive from this, and submit()'s guard reads canSubmit. It
 * introduces no gating beyond what the template scattered before, with one deliberate,
 * handoff-specified extension: a seeded same-repo issue satisfies the prompt requirement
 * ("prompt non-empty OR an issue is seeded").
 */
function deriveBlocker(i: ReadinessInput): ReadinessBlocker | null {
  if (i.submitting) return "submitting";
  if (i.uploading) return "uploading";
  if (i.repairing) return "repairing";
  if (!i.repoResolved) return "no_repo";
  if (i.baseMissing) return "base_missing";
  if (i.promptEmpty && !i.issueSeeded) return "empty_prompt";
  if (i.noPredecessor) return "no_predecessor";
  if (i.choosingMachine) return "choosing_machine";
  if (i.noMachine) return "no_machine";
  if (i.requirementsUnclear) return "requirements_unclear";
  if (i.requirementsPending) return "requirements_pending";
  return null;
}

function deriveAdvisories(i: ReadinessInput): ReadinessAdvisory[] {
  const advisories: ReadinessAdvisory[] = [];
  if (i.upstreamLoading) advisories.push("checking");
  else if (i.upstream?.diverged) advisories.push("diverged");
  else if (i.upstream && i.upstream.behind > 0) advisories.push("behind");
  // A likely usage hold applies to the Claude quota only; Codex is the suggested
  // alternative, not a held path — so the dual-CTA advisory is Claude-scoped.
  if (i.holdLikely && i.provider === "claude") advisories.push("hold_likely");
  return advisories;
}

export function deriveReadiness(i: ReadinessInput): Readiness {
  const blocker = deriveBlocker(i);
  return { canSubmit: blocker === null, blocker, advisories: deriveAdvisories(i) };
}
