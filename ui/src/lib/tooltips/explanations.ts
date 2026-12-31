import type { ChecksState, ClaudeShipSignal, ScheduleUsageLimit } from "#lib/types.js";
import { usageLimitChip, schedulePauseWhen } from "#lib/schedules.svelte.js";
import { placementLoadObservation } from "#lib/placement.js";
import { m } from "#lib/paraglide/messages.js";
import type { TooltipExplanation, TooltipRow } from "./content";
import type { EgressRiskReason } from "#lib/egress-trust.js";
import {
  ASSISTANT_ACTION_GROUPS,
  type AssistantActionGroup,
  type AssistantPermissions,
  type Placement,
  type PlacementWait,
  type RemoteDispatch,
  type SessionConnection,
  type SessionHost,
} from "#lib/types.js";
import { statusLabel } from "#lib/format.js";
import {
  assistantActionLevelLabel,
  assistantGroupHint,
  assistantGroupTitle,
  assistantShellLevelLabel,
} from "#lib/assistant-permissions.js";
import { basename } from "#lib/basename.js";
import { lastKnownLabel, platformName, type MirroredSession } from "#lib/remote-sessions.js";
import { capabilityList, placementReason } from "#lib/placement.js";
import { isBlocked, missingList, offlineLabel } from "#lib/remote-dispatches.js";

export function planGateExplanation(): TooltipExplanation {
  return {
    title: m.gloss_plan_gate_term(),
    summary: m.gloss_plan_gate_def(),
    sections: [
      { label: m.tooltip_process(), text: m.tooltip_plan_gate_process() },
      { label: m.tooltip_release(), text: m.tooltip_plan_gate_release() },
      { label: m.tooltip_claude(), text: m.tooltip_plan_gate_claude() },
      { label: m.tooltip_codex(), text: m.tooltip_plan_gate_codex() },
    ],
  };
}

/** The plan panel's approval figures (#3515): what a review round, a blocking finding and a note mean. */
export function planReleaseExplanation(): TooltipExplanation {
  return {
    title: m.planpanel_release_info(),
    summary: m.tooltip_plan_release_summary(),
    sections: [
      { label: m.planpanel_release_round(), text: m.tooltip_plan_release_round() },
      { label: m.planpanel_release_findings(), text: m.tooltip_plan_release_findings() },
      { label: m.planpanel_release_notes(), text: m.tooltip_plan_release_notes() },
    ],
  };
}

export function autopilotExplanation(): TooltipExplanation {
  return {
    title: m.gloss_autopilot_term(),
    summary: m.gloss_autopilot_def(),
    sections: [
      { label: m.tooltip_when_off(), text: m.tooltip_autopilot_off() },
      { label: m.gloss_plan_gate_term(), text: m.tooltip_autopilot_plan_gate() },
      { label: m.tooltip_codex(), text: m.tooltip_autopilot_codex() },
      { label: m.tooltip_scope(), text: m.tooltip_autopilot_scope() },
    ],
  };
}

/** Repo settings › Start › Stop gate check (#4583). */
export function checkCommandExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_checkcommand_title(),
    summary: m.tooltip_checkcommand_summary(),
    sections: [
      { label: m.tooltip_checkcommand_when(), text: m.tooltip_checkcommand_when_body() },
      { label: m.tooltip_checkcommand_empty(), text: m.tooltip_checkcommand_empty_body() },
      { label: m.tooltip_checkcommand_cost(), text: m.tooltip_checkcommand_cost_body() },
    ],
  };
}

export function coldResumeExplanation(params: {
  context: string;
  units: string;
}): TooltipExplanation {
  return {
    title: m.tooltip_cold_title(),
    summary: m.tooltip_cold_summary(params),
    sections: [
      { label: m.tooltip_cold_cost(params), text: m.tooltip_cold_cost_body(params) },
      { label: m.tooltip_cold_choice(), text: m.tooltip_cold_choice_body() },
    ],
  };
}

/** "Resolve conflicts" on a conflicting epic landing PR (#1841): what the agent does + its cost. */
export function landingConflictReworkExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_landing_conflicts_title(),
    summary: m.tooltip_landing_conflicts_summary(),
    sections: [
      { label: m.tooltip_landing_conflicts_does(), text: m.tooltip_landing_conflicts_does_body() },
      {
        label: m.tooltip_landing_conflicts_consequence(),
        text: m.tooltip_landing_conflicts_consequence_body(),
      },
    ],
  };
}

/** Epic landing card "Fix CI failures" (#2872): what the repair agent does, what it costs, what follows. */
export function landingCiRepairExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_landing_ci_title(),
    summary: m.tooltip_landing_ci_summary(),
    sections: [
      { label: m.tooltip_landing_ci_does(), text: m.tooltip_landing_ci_does_body() },
      { label: m.tooltip_landing_ci_cost(), text: m.tooltip_landing_ci_cost_body() },
      { label: m.tooltip_landing_ci_after(), text: m.tooltip_landing_ci_after_body() },
    ],
  };
}

/** Settings → Up Next readiness rerank (#2535): what reorders, what it costs, what happens when it can't. */
export function upNextReadinessExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_up_next_readiness_title(),
    summary: m.tooltip_up_next_readiness_summary(),
    sections: [
      { label: m.tooltip_up_next_readiness_does(), text: m.tooltip_up_next_readiness_does_body() },
      { label: m.tooltip_up_next_readiness_cost(), text: m.tooltip_up_next_readiness_cost_body() },
      {
        label: m.tooltip_up_next_readiness_fallback(),
        text: m.tooltip_up_next_readiness_fallback_body(),
      },
    ],
  };
}

/** Settings → Session "Superpowers in attended sessions": what off drops, who it reaches, when. */
export function attendedSuperpowersExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_attended_superpowers_title(),
    summary: m.tooltip_attended_superpowers_summary(),
    sections: [
      {
        label: m.tooltip_attended_superpowers_off(),
        text: m.tooltip_attended_superpowers_off_body(),
      },
      {
        label: m.tooltip_attended_superpowers_scope(),
        text: m.tooltip_attended_superpowers_scope_body(),
      },
      { label: m.tooltip_agent_ext_when(), text: m.tooltip_attended_superpowers_when_body() },
      { label: m.tooltip_agent_ext_risk(), text: m.tooltip_attended_superpowers_risk_body() },
    ],
  };
}

/** Settings → Decision model "Fast stop classifier" (#3071) — what JEV decides and what it costs. */
export function stopClassifierExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_stop_classifier_title(),
    summary: m.tooltip_stop_classifier_summary(),
    sections: [
      { label: m.tooltip_stop_classifier_does(), text: m.tooltip_stop_classifier_does_body() },
      { label: m.tooltip_stop_classifier_cost(), text: m.tooltip_stop_classifier_cost_body() },
      {
        label: m.tooltip_stop_classifier_fallback(),
        text: m.tooltip_stop_classifier_fallback_body(),
      },
    ],
  };
}

/** Settings → Decision model "Blocked-pane double check" (#3071) — its modes and why it is safe. */
export function blockBackstopExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_block_backstop_title(),
    summary: m.tooltip_block_backstop_summary(),
    sections: [
      { label: m.tooltip_block_backstop_modes(), text: m.tooltip_block_backstop_modes_body() },
      { label: m.tooltip_block_backstop_cost(), text: m.tooltip_block_backstop_cost_body() },
      {
        label: m.tooltip_block_backstop_fallback(),
        text: m.tooltip_block_backstop_fallback_body(),
      },
    ],
  };
}

/** Settings → Workspace "Warm window" (#2837): what cold means and what 0 does. */
export function warmWindowExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_warm_window_title(),
    summary: m.tooltip_warm_window_summary(),
    sections: [
      { label: m.tooltip_warm_window_activity(), text: m.tooltip_warm_window_activity_body() },
      { label: m.tooltip_warm_window_cold(), text: m.tooltip_warm_window_cold_body() },
      { label: m.tooltip_warm_window_warm_again(), text: m.tooltip_warm_window_warm_again_body() },
      { label: m.tooltip_warm_window_off(), text: m.tooltip_warm_window_off_body() },
    ],
  };
}

/** A cold repo (#2837): the REPOS "cold" pill and the `cold-repo` glossary term. */
export function coldRepoExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_cold_repo_title(),
    summary: m.gloss_cold_repo_def(),
    sections: [
      { label: m.tooltip_cold_repo_reads(), text: m.tooltip_cold_repo_reads_body() },
      { label: m.tooltip_cold_repo_counts(), text: m.tooltip_cold_repo_counts_body() },
      { label: m.tooltip_cold_repo_warm(), text: m.tooltip_cold_repo_warm_body() },
    ],
  };
}

/** Settings → Workspace "House Stack" (#3108) — what the list feeds and why a failure pins nothing. */
export function houseStackExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_house_stack_title(),
    summary: m.tooltip_house_stack_summary(),
    sections: [
      { label: m.tooltip_house_stack_does(), text: m.tooltip_house_stack_does_body() },
      { label: m.tooltip_house_stack_pins(), text: m.tooltip_house_stack_pins_body() },
      { label: m.tooltip_house_stack_failure(), text: m.tooltip_house_stack_failure_body() },
    ],
  };
}

/** Review banner "Hold" — what holding an in-flight review does and what it costs. */
export function reviewHoldExplanation(): TooltipExplanation {
  return {
    title: m.reviewbanner_tip_hold_title(),
    summary: m.reviewbanner_tip_hold_summary(),
    sections: [
      { label: m.reviewbanner_tip_then(), text: m.reviewbanner_tip_hold_then() },
      { label: m.reviewbanner_tip_cost(), text: m.reviewbanner_tip_hold_cost() },
      { label: m.reviewbanner_tip_note(), text: m.reviewbanner_tip_hold_note() },
    ],
  };
}

/** Review banner "Resume" — releasing a held review. */
export function reviewResumeExplanation(): TooltipExplanation {
  return {
    title: m.reviewbanner_tip_resume_title(),
    summary: m.reviewbanner_tip_resume_summary(),
    sections: [{ label: m.reviewbanner_tip_then(), text: m.reviewbanner_tip_resume_then() }],
  };
}

/** Review banner "Cancel" — discarding the in-flight review. */
export function reviewCancelExplanation(): TooltipExplanation {
  return {
    title: m.reviewbanner_tip_cancel_title(),
    summary: m.reviewbanner_tip_cancel_summary(),
    sections: [
      { label: m.reviewbanner_tip_cost(), text: m.reviewbanner_tip_cancel_cost() },
      { label: m.reviewbanner_tip_then(), text: m.reviewbanner_tip_cancel_then() },
    ],
  };
}

/** Review banner "Restart" — a fresh review after a cancel. */
export function reviewRestartExplanation(): TooltipExplanation {
  return {
    title: m.reviewbanner_tip_restart_title(),
    summary: m.reviewbanner_tip_restart_summary(),
    sections: [{ label: m.reviewbanner_tip_cost(), text: m.reviewbanner_tip_restart_cost() }],
  };
}

/** Glossary + Repos-dialog slot line (#2620): what an agent slot is, who holds one, how to add more. */
export function agentSlotExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_agent_slot_title(),
    summary: m.gloss_agent_slot_def(),
    sections: [
      { label: m.tooltip_agent_slot_holders(), text: m.tooltip_agent_slot_holders_body() },
      { label: m.tooltip_agent_slot_full(), text: m.tooltip_agent_slot_full_body() },
      { label: m.tooltip_agent_slot_change(), text: m.tooltip_agent_slot_change_body() },
    ],
  };
}

/** "One epic leads at a time" (#2620): another epic queues behind the leader (#2624) or a start
 *  supersedes it, and the old epic winds down. */
export function epicLeadExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_epic_lead_title(),
    summary: m.tooltip_epic_lead_summary(),
    sections: [
      { label: m.tooltip_epic_lead_queue(), text: m.tooltip_epic_lead_queue_body() },
      { label: m.tooltip_epic_lead_previous(), text: m.tooltip_epic_lead_previous_body() },
      { label: m.tooltip_epic_lead_slots(), text: m.tooltip_epic_lead_slots_body() },
    ],
  };
}

/** The repo overview's run area (#2639): one epic leads per repo, hand-started tasks hold no
 *  slot, and what the state dot's shape says. */
export function repoOverviewRunExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_repo_run_title(),
    summary: m.tooltip_repo_run_summary(),
    sections: [
      { label: m.tooltip_repo_run_lead(), text: m.tooltip_repo_run_lead_body() },
      { label: m.tooltip_repo_run_manual(), text: m.tooltip_repo_run_manual_body() },
      { label: m.tooltip_repo_run_dot(), text: m.tooltip_repo_run_dot_body() },
    ],
  };
}

/** The epic run region's live-state indicator (#2620). */
export function epicRunStateExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_epic_run_state_title(),
    summary: m.tooltip_epic_run_state_summary(),
    sections: [
      { label: m.tooltip_epic_run_state_next(), text: m.tooltip_epic_run_state_next_body() },
      { label: m.tooltip_epic_run_state_you(), text: m.tooltip_epic_run_state_you_body() },
    ],
  };
}

/** The REPO / EPIC / HOST chip on an epic halt's cause (#3454): where the cause lives, and so
 *  how far a fix reaches. */
export function autoFixScopeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_autofix_scope_title(),
    summary: m.tooltip_autofix_scope_summary(),
    sections: [
      { label: m.tooltip_autofix_scope_repo(), text: m.tooltip_autofix_scope_repo_body() },
      { label: m.tooltip_autofix_scope_epic(), text: m.tooltip_autofix_scope_epic_body() },
      { label: m.tooltip_autofix_scope_host(), text: m.tooltip_autofix_scope_host_body() },
    ],
  };
}

/** Epic landing toggle (#3191) — integration branch vs incremental, the cost of landing
 *  incrementally, and why the choice locks once the epic has run. */
export function epicLandingExplanation(locked: boolean): TooltipExplanation {
  return {
    title: m.tooltip_epic_landing_title(),
    summary: locked ? m.tooltip_epic_landing_locked_summary() : m.tooltip_epic_landing_summary(),
    sections: [
      {
        label: m.tooltip_epic_landing_integration(),
        text: m.tooltip_epic_landing_integration_body(),
      },
      {
        label: m.tooltip_epic_landing_incremental(),
        text: m.tooltip_epic_landing_incremental_body(),
      },
      { label: m.tooltip_epic_landing_cost(), text: m.tooltip_epic_landing_cost_body() },
      {
        label: m.tooltip_epic_landing_locked(),
        text: locked
          ? m.tooltip_epic_landing_locked_body()
          : m.tooltip_epic_landing_unlocked_body(),
      },
    ],
  };
}

/** Terminal auto-merge strip — what full auto-merge does and when it needs the operator. */
export function autoMergeStripExplanation(): TooltipExplanation {
  return {
    title: m.automergebanner_tip_title(),
    summary: m.automergebanner_tip_summary(),
    sections: [
      { label: m.automergebanner_tip_you(), text: m.automergebanner_tip_you_body() },
      { label: m.automergebanner_tip_waits(), text: m.automergebanner_tip_waits_body() },
      { label: m.automergebanner_tip_needs_you(), text: m.automergebanner_tip_needs_you_body() },
    ],
  };
}

/** Top "Full-auto merge" strip — when the merge train shows up there and when it needs you. */
export function mergeTrainStripExplanation(): TooltipExplanation {
  return {
    title: m.automation_automerge_name(),
    summary: m.mergetrain_tip_summary(),
    sections: [
      { label: m.mergetrain_tip_shows(), text: m.mergetrain_tip_shows_body() },
      { label: m.mergetrain_tip_red(), text: m.mergetrain_tip_red_body() },
      { label: m.mergetrain_tip_change(), text: m.mergetrain_tip_change_body() },
    ],
  };
}

/** Issues panel rate-limit notice — whether GitHub's API limit can be raised, and what to
 *  do meanwhile. `resumeTime` is the reload time the notice shows, or null when unknown. */
export function githubRateLimitRaiseExplanation(resumeTime: string | null): TooltipExplanation {
  return {
    title: m.issues_ratelimit_raise_title(),
    summary: m.issues_ratelimit_raise_summary(),
    sections: [
      { label: m.issues_ratelimit_raise_no_label(), text: m.issues_ratelimit_raise_no() },
      { label: m.issues_ratelimit_raise_yes_label(), text: m.issues_ratelimit_raise_yes() },
      { label: m.issues_ratelimit_raise_cost_label(), text: m.issues_ratelimit_raise_cost() },
      {
        label: m.issues_ratelimit_raise_now_label(),
        text:
          resumeTime === null
            ? m.issues_ratelimit_raise_now_unknown()
            : m.issues_ratelimit_raise_now({ time: resumeTime }),
      },
    ],
  };
}

/** What remains between completed sub-tasks and an epic landing in main. */
export function epicsToLandExplanation(): TooltipExplanation {
  return {
    title: m.integrated_epics_help_title(),
    summary: m.integrated_epics_help_summary(),
    sections: [
      { label: m.integrated_epics_help_landing_label(), text: m.integrated_epics_help_landing() },
      { label: m.integrated_epics_help_you_label(), text: m.integrated_epics_help_you() },
      { label: m.integrated_epics_dismiss(), text: m.integrated_epics_help_remove() },
      { label: m.integrated_epics_help_excluded_label(), text: m.integrated_epics_help_excluded() },
    ],
  };
}

/** #3838: the "Successfully completed" band — what lands an epic there and what confirming does. */
export function succeededEpicsExplanation(): TooltipExplanation {
  return {
    title: m.succeeded_epics_help_title(),
    summary: m.succeeded_epics_help_summary(),
    sections: [
      { label: m.succeeded_epics_ack(), text: m.succeeded_epics_help_confirm() },
      { label: m.succeeded_epics_help_not_label(), text: m.succeeded_epics_help_not() },
      { label: m.succeeded_epics_help_scope_label(), text: m.succeeded_epics_help_scope() },
    ],
  };
}

export function landingPrExplanation(): TooltipExplanation {
  return {
    title: m.gloss_landing_pr_term(),
    summary: m.gloss_landing_pr_def(),
    sections: [
      { label: m.tooltip_process(), text: m.integrated_epics_help_landing() },
      { label: m.integrated_epics_help_you_label(), text: m.integrated_epics_help_you() },
    ],
  };
}

export function integrationBranchExplanation(): TooltipExplanation {
  return {
    title: m.gloss_integration_branch_term(),
    summary: m.gloss_integration_branch_def(),
    sections: [
      { label: m.integrated_epics_help_landing_label(), text: m.integrated_epics_help_landing() },
      { label: m.integrated_epics_help_excluded_label(), text: m.integrated_epics_help_excluded() },
    ],
  };
}

/** Repo settings → "Repo mode" (#3443): GitHub or local Git only — built from the former
 *  Lightweight switch's copy. */
export function repoModeExplanation(): TooltipExplanation {
  return {
    title: m.reposettings_mode_label(),
    summary: m.reposettings_mode_tip_summary(),
    sections: [{ label: m.reposettings_mode_local(), text: m.automation_lightweight_detail() }],
  };
}

/** Agent → "Android SDK in the sandbox": what a session gets, its cost, what the host needs. */
export function androidSdkExplanation(): TooltipExplanation {
  return {
    title: m.automation_android_sdk_name(),
    summary: m.tooltip_android_sdk_summary(),
    sections: [
      { label: m.tooltip_android_sdk_gets(), text: m.tooltip_android_sdk_gets_body() },
      { label: m.tooltip_android_sdk_cost(), text: m.tooltip_android_sdk_cost_body() },
      { label: m.tooltip_android_sdk_needs(), text: m.tooltip_android_sdk_needs_body() },
      { label: m.tooltip_android_sdk_switch(), text: m.tooltip_android_sdk_switch_body() },
    ],
  };
}

/** Automation → "Shared browser": what the per-repo logged-in Chromium is for, who can read its
 *  logins, and what it needs. */
export function sharedBrowserExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_shared_browser_title(),
    summary: m.tooltip_shared_browser_summary(),
    sections: [
      { label: m.tooltip_shared_browser_for(), text: m.tooltip_shared_browser_for_body() },
      { label: m.tooltip_shared_browser_cost(), text: m.tooltip_shared_browser_cost_body() },
      { label: m.tooltip_shared_browser_needs(), text: m.tooltip_shared_browser_needs_body() },
    ],
  };
}

/** Agent → "Postgres on request" (#4232): what the per-repo switch gives agents, what each one
 *  gets, the every-spawn option and its injected env (#4238), its limits, and what it needs. */
export function postgresExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_postgres_title(),
    summary: m.tooltip_postgres_summary(),
    sections: [
      { label: m.tooltip_postgres_for(), text: m.tooltip_postgres_for_body() },
      { label: m.tooltip_postgres_auto(), text: m.tooltip_postgres_auto_body() },
      { label: m.tooltip_postgres_env(), text: m.tooltip_postgres_env_body() },
      { label: m.tooltip_postgres_lifecycle(), text: m.tooltip_postgres_lifecycle_body() },
      { label: m.tooltip_postgres_needs(), text: m.tooltip_postgres_needs_body() },
    ],
  };
}

/** Automation → "claude.ai connectors": what the per-repo switch unlocks, what agents can then
 *  reach, what it needs, and what flipping it does to running sessions. */
export function claudeAiConnectorsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_claudeai_connectors_title(),
    summary: m.tooltip_claudeai_connectors_summary(),
    sections: [
      {
        label: m.tooltip_claudeai_connectors_for(),
        text: m.tooltip_claudeai_connectors_for_body(),
      },
      {
        label: m.tooltip_claudeai_connectors_cost(),
        text: m.tooltip_claudeai_connectors_cost_body(),
      },
      {
        label: m.tooltip_claudeai_connectors_needs(),
        text: m.tooltip_claudeai_connectors_needs_body(),
      },
      {
        label: m.tooltip_claudeai_connectors_switch(),
        text: m.tooltip_claudeai_connectors_switch_body(),
      },
    ],
  };
}

/** Plugins & skills per repo (#3780): what the limit drops, what always stays, when it applies. */
export function agentExtensionsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_agent_ext_title(),
    summary: m.tooltip_agent_ext_summary(),
    sections: [
      { label: m.tooltip_agent_ext_drops(), text: m.tooltip_agent_ext_drops_body() },
      { label: m.tooltip_agent_ext_keeps(), text: m.tooltip_agent_ext_keeps_body() },
      { label: m.tooltip_agent_ext_when(), text: m.tooltip_agent_ext_when_body() },
      { label: m.tooltip_agent_ext_risk(), text: m.tooltip_agent_ext_risk_body() },
    ],
  };
}

/** Browser allowed hosts (#2898): what to enter, what is always refused, what else it needs. */
export function browserAllowedHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_browser_hosts_title(),
    summary: m.tooltip_browser_hosts_summary(),
    sections: [
      { label: m.tooltip_browser_hosts_allowed(), text: m.tooltip_browser_hosts_allowed_body() },
      { label: m.tooltip_browser_hosts_refused(), text: m.tooltip_browser_hosts_refused_body() },
      { label: m.tooltip_browser_hosts_needs(), text: m.tooltip_browser_hosts_needs_body() },
    ],
  };
}

/** Repo settings › Sandbox › Extra allowed hosts (#3446): the per-repo egress allowlist extras. */
export function egressExtraHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_hosts_title(),
    summary: m.tooltip_egress_hosts_summary(),
    sections: [
      { label: m.tooltip_egress_hosts_enter(), text: m.tooltip_egress_hosts_enter_body() },
      { label: m.tooltip_egress_hosts_builtin(), text: m.tooltip_egress_hosts_builtin_body() },
      { label: m.tooltip_egress_hosts_applies(), text: m.tooltip_egress_hosts_applies_body() },
    ],
  };
}

/** Repo settings › Agent › Shared repositories: what sessions get, where it applies, the risk. */
export function sharedReposExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_shared_repos_title(),
    summary: m.tooltip_shared_repos_summary(),
    sections: [
      { label: m.tooltip_shared_repos_applies(), text: m.tooltip_shared_repos_applies_body() },
      { label: m.tooltip_shared_repos_needs(), text: m.tooltip_shared_repos_needs_body() },
      { label: m.tooltip_shared_repos_risk(), text: m.tooltip_shared_repos_risk_body() },
    ],
  };
}

/** Repo settings › Agent › Agent secrets (#4122): who gets them, where they're readable, what to
 *  store, when a change applies. */
export function agentSecretsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_agent_secrets_title(),
    summary: m.tooltip_agent_secrets_summary(),
    sections: [
      { label: m.tooltip_agent_secrets_who(), text: m.tooltip_agent_secrets_who_body() },
      { label: m.tooltip_agent_secrets_where(), text: m.tooltip_agent_secrets_where_body() },
      { label: m.tooltip_agent_secrets_advice(), text: m.tooltip_agent_secrets_advice_body() },
      { label: m.tooltip_agent_secrets_when(), text: m.tooltip_agent_secrets_when_body() },
    ],
  };
}

/** Settings › Session's move-to-standard nudge (#4586): what the move changes, costs, and how to undo it. */
export function trustedReposMoveExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_trusted_repos_title(),
    summary: m.tooltip_trusted_repos_summary(),
    sections: [
      { label: m.tooltip_trusted_repos_changes(), text: m.tooltip_trusted_repos_changes_body() },
      { label: m.tooltip_trusted_repos_costs(), text: m.tooltip_trusted_repos_costs_body() },
      { label: m.tooltip_trusted_repos_running(), text: m.tooltip_trusted_repos_running_body() },
      { label: m.tooltip_trusted_repos_revert(), text: m.tooltip_trusted_repos_revert_body() },
    ],
  };
}

/** Settings › Session › Standard allowed hosts: what the list is, who gets it, when it applies. */
export function egressStandardHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_standard_title(),
    summary: m.tooltip_egress_standard_summary(),
    sections: [
      { label: m.tooltip_egress_standard_who(), text: m.tooltip_egress_standard_who_body() },
      { label: m.tooltip_egress_hosts_enter(), text: m.tooltip_egress_hosts_enter_body() },
      {
        label: m.tooltip_egress_standard_applies(),
        text: m.tooltip_egress_standard_applies_body(),
      },
    ],
  };
}

/** Repo settings › Agent › Include standard hosts: Inherit/On/Off and what changes. */
export function egressIncludeStandardExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_include_title(),
    summary: m.tooltip_egress_include_summary(),
    sections: [
      { label: m.tooltip_egress_include_choices(), text: m.tooltip_egress_include_choices_body() },
      { label: m.tooltip_egress_include_edit(), text: m.tooltip_egress_include_edit_body() },
    ],
  };
}

/** Settings › Session › Muted hosts: still blocked, what goes quiet, how to undo. */
export function egressMutedHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_muted_title(),
    summary: m.tooltip_egress_muted_summary(),
    sections: [
      { label: m.tooltip_egress_muted_quiet(), text: m.tooltip_egress_muted_quiet_body() },
      { label: m.tooltip_egress_muted_enter(), text: m.tooltip_egress_muted_enter_body() },
      { label: m.tooltip_egress_muted_undo(), text: m.tooltip_egress_muted_undo_body() },
    ],
  };
}

/** Repo settings › Agent › Blocked hosts (#3922): what the list holds, how Allow asks, when it
 *  applies and how to learn a repo's hosts without opening the network. */
export function egressBlockedHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_blocked_title(),
    summary: m.tooltip_egress_blocked_summary(),
    sections: [
      { label: m.tooltip_egress_blocked_shows(), text: m.tooltip_egress_blocked_shows_body() },
      { label: m.tooltip_egress_blocked_tiers(), text: m.tooltip_egress_blocked_tiers_body() },
      { label: m.tooltip_egress_blocked_applies(), text: m.tooltip_egress_blocked_applies_body() },
      { label: m.tooltip_egress_blocked_learn(), text: m.tooltip_egress_blocked_learn_body() },
    ],
  };
}

/** Repo settings › Agent › Suggested hosts (#3927): where the hosts come from, how Allow asks,
 *  when it applies and why a lockfile host still deserves a look. */
export function egressSuggestedHostsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_egress_suggested_title(),
    summary: m.tooltip_egress_suggested_summary(),
    sections: [
      { label: m.tooltip_egress_suggested_shows(), text: m.tooltip_egress_suggested_shows_body() },
      { label: m.tooltip_egress_blocked_tiers(), text: m.tooltip_egress_blocked_tiers_body() },
      { label: m.tooltip_egress_blocked_applies(), text: m.tooltip_egress_blocked_applies_body() },
      { label: m.tooltip_egress_suggested_check(), text: m.tooltip_egress_suggested_check_body() },
    ],
  };
}

/** The short name of a risky-host class (#3922), for badges, confirms and warnings. */
export function egressRiskLabel(reason: EgressRiskReason): string {
  switch (reason) {
    case "ip":
      return m.egress_risk_ip();
    case "idn":
      return m.egress_risk_idn();
    case "paste":
      return m.egress_risk_paste();
    case "tunnel":
      return m.egress_risk_tunnel();
    case "oast":
      return m.egress_risk_oast();
    case "hosting":
      return m.egress_risk_hosting();
    case "chatbot":
      return m.egress_risk_chatbot();
    case "subdomain":
      return m.egress_risk_subdomain();
    case "wildcard":
      return m.egress_risk_wildcard();
  }
}

function egressRiskWhy(reason: EgressRiskReason): string {
  switch (reason) {
    case "ip":
      return m.tooltip_egress_risk_ip_body();
    case "idn":
      return m.tooltip_egress_risk_idn_body();
    case "paste":
      return m.tooltip_egress_risk_paste_body();
    case "tunnel":
      return m.tooltip_egress_risk_tunnel_body();
    case "oast":
      return m.tooltip_egress_risk_oast_body();
    case "hosting":
      return m.tooltip_egress_risk_hosting_body();
    case "chatbot":
      return m.tooltip_egress_risk_chatbot_body();
    case "subdomain":
      return m.tooltip_egress_risk_subdomain_body();
    case "wildcard":
      return m.tooltip_egress_risk_wildcard_body();
  }
}

/** A risky egress host (#3922): why its class can carry data out, and what allowing it does. */
export function egressRiskExplanation(reason: EgressRiskReason): TooltipExplanation {
  return {
    title: m.tooltip_egress_risk_title({ reason: egressRiskLabel(reason) }),
    summary: egressRiskWhy(reason),
    sections: [
      { label: m.tooltip_egress_risk_allow(), text: m.tooltip_egress_risk_allow_body() },
      { label: m.tooltip_egress_risk_instead(), text: m.tooltip_egress_risk_instead_body() },
    ],
  };
}

/** Repo settings › Autonomy (#3445): what a level sets, what it leaves, and the custom mix. */
export function autonomyExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_autonomy_title(),
    summary: m.tooltip_autonomy_summary(),
    sections: [
      { label: m.tooltip_autonomy_sets(), text: m.tooltip_autonomy_sets_body() },
      { label: m.tooltip_autonomy_keeps(), text: m.tooltip_autonomy_keeps_body() },
      { label: m.tooltip_autonomy_custom(), text: m.tooltip_autonomy_custom_body() },
    ],
  };
}

/** Repo settings › Auto-Drain › Priority labels (#3446): labels drained before the rest. */
export function priorityLabelsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_priority_labels_title(),
    summary: m.tooltip_priority_labels_summary(),
    sections: [
      { label: m.tooltip_priority_labels_match(), text: m.tooltip_priority_labels_match_body() },
      { label: m.tooltip_priority_labels_needs(), text: m.tooltip_priority_labels_needs_body() },
      { label: m.tooltip_priority_labels_limits(), text: m.tooltip_priority_labels_limits_body() },
    ],
  };
}

/** Browser View "Pop out" (#2896): where it opens and what happens to the other view. */
export function browserPopoutExplanation(): TooltipExplanation {
  return {
    title: m.viewport_browser_popout_tip_title(),
    summary: m.viewport_browser_popout_tip_summary(),
    sections: [
      {
        label: m.viewport_browser_popout_tip_one(),
        text: m.viewport_browser_popout_tip_one_body(),
      },
      {
        label: m.viewport_browser_popout_tip_close(),
        text: m.viewport_browser_popout_tip_close_body(),
      },
    ],
  };
}

/** New Task "Research" mode button: what it produces and which guards it switches off. */
export function researchModeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_mode_research_title(),
    summary: m.tooltip_mode_research_summary(),
    sections: [
      { label: m.tooltip_mode_research_output(), text: m.tooltip_mode_research_output_body() },
      { label: m.tooltip_mode_research_guards(), text: m.tooltip_mode_research_guards_body() },
    ],
  };
}

/** New Task "Epic" mode button: what the draft holds and when GitHub is touched. */
export function epicModeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_mode_epic_title(),
    summary: m.tooltip_mode_epic_summary(),
    sections: [
      { label: m.tooltip_mode_epic_draft(), text: m.tooltip_mode_epic_draft_body() },
      { label: m.tooltip_mode_epic_github(), text: m.tooltip_mode_epic_github_body() },
    ],
  };
}

/** New Task "Plain" mode button: what stays and what Shepherd leaves out. */
export function plainModeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_mode_plain_title(),
    summary: m.tooltip_mode_plain_summary(),
    sections: [
      { label: m.tooltip_mode_plain_kept(), text: m.tooltip_mode_plain_kept_body() },
      { label: m.tooltip_mode_plain_dropped(), text: m.tooltip_mode_plain_dropped_body() },
    ],
  };
}

/** New Task "Bootstrap" mode button (#3109): what one bootstrap session delivers and what it needs. */
export function bootstrapModeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_mode_bootstrap_title(),
    summary: m.tooltip_mode_bootstrap_summary(),
    sections: [
      { label: m.tooltip_mode_bootstrap_output(), text: m.tooltip_mode_bootstrap_output_body() },
      { label: m.tooltip_mode_bootstrap_pins(), text: m.tooltip_mode_bootstrap_pins_body() },
      { label: m.tooltip_mode_bootstrap_guards(), text: m.tooltip_mode_bootstrap_guards_body() },
      { label: m.tooltip_mode_bootstrap_phases(), text: m.tooltip_mode_bootstrap_phases_body() },
    ],
  };
}

/** New Task per-task sandbox select: what each profile confines. */
export function sandboxOverrideExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_sandbox_title(),
    summary: m.tooltip_sandbox_summary(),
    sections: [
      { label: m.tooltip_sandbox_default(), text: m.tooltip_sandbox_default_body() },
      { label: m.tooltip_sandbox_standard(), text: m.tooltip_sandbox_standard_body() },
      { label: m.tooltip_sandbox_autonomous(), text: m.tooltip_sandbox_autonomous_body() },
      { label: m.tooltip_sandbox_tokens(), text: m.tooltip_sandbox_tokens_body() },
    ],
  };
}

/** Plan-gated execution effort (#3434): what the switch at Go does and what it costs. */
export function executionEffortExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_execution_effort_title(),
    summary: m.tooltip_execution_effort_summary(),
    sections: [
      { label: m.tooltip_execution_effort_when(), text: m.tooltip_execution_effort_when_body() },
      { label: m.tooltip_execution_effort_same(), text: m.tooltip_execution_effort_same_body() },
      { label: m.tooltip_execution_effort_fail(), text: m.tooltip_execution_effort_fail_body() },
    ],
  };
}

/** Operator Assistant (#1446): the Assist toggle and the panel's mode chip. With `permissions`,
 *  "What it may do" lists each Settings → Assistant row with its level; `settingsLink` adds the
 *  footer saying a click opens that section (the chip). */
export function operatorAssistantExplanation(
  permissions: AssistantPermissions | null = null,
  settingsLink = false,
  /** The toggle chord's label (⌘J / Ctrl+J), where a keyboard can press it. */
  shortcut: string | null = null,
): TooltipExplanation {
  const footer = [
    ...(shortcut ? [m.operator_assistant_tip_shortcut({ chord: shortcut })] : []),
    ...(settingsLink ? [m.operator_assistant_tip_open_settings()] : []),
  ];
  return {
    title: m.operator_assistant_title(),
    summary: m.operator_assistant_tip_summary(),
    sections: [
      { label: m.operator_assistant_tip_reads(), text: m.operator_assistant_tip_reads_body() },
      {
        label: m.operator_assistant_tip_may(),
        text: m.operator_assistant_tip_may_body(),
        rows: permissions
          ? [
              {
                text: m.settings_assistant_shell_title(),
                aside: assistantShellLevelLabel(permissions.shell),
              },
              ...ASSISTANT_ACTION_GROUPS.map((g) => ({
                text: assistantGroupTitle(g),
                aside: assistantActionLevelLabel(permissions[g]),
              })),
            ]
          : undefined,
      },
      { label: m.operator_assistant_tip_herdr(), text: m.operator_assistant_tip_herdr_body() },
    ],
    footer: footer.length ? footer : undefined,
  };
}

/** Settings → Assistant, the shell row: what each level lets run. */
export function assistantShellExplanation(): TooltipExplanation {
  return {
    title: m.settings_assistant_shell_title(),
    summary: m.settings_assistant_shell_tip_summary(),
    sections: [
      {
        label: m.settings_assistant_tip_levels(),
        text: "",
        rows: [
          { text: m.settings_assistant_shell_tip_off() },
          { text: m.settings_assistant_shell_tip_ask() },
          { text: m.settings_assistant_shell_tip_read() },
          { text: m.settings_assistant_shell_tip_all() },
        ],
      },
      { label: m.settings_assistant_tip_locked(), text: m.settings_assistant_tip_locked_body() },
    ],
  };
}

/** Settings → Assistant, one action group's row: the levels, and what Allowed costs. */
export function assistantGroupExplanation(group: AssistantActionGroup): TooltipExplanation {
  return {
    title: assistantGroupTitle(group),
    summary: assistantGroupHint(group),
    sections: [
      {
        label: m.settings_assistant_tip_levels(),
        text: "",
        rows: [
          { text: m.settings_assistant_tip_off() },
          { text: m.settings_assistant_tip_ask() },
          { text: m.settings_assistant_tip_allow() },
        ],
      },
      { label: m.settings_assistant_tip_risk(), text: m.settings_assistant_tip_risk_body() },
    ],
  };
}

/** New Task "Run on" (#2763): how Automatic chooses the machine (#2772), where the session starts,
 *  what the machine has of the code, and what happens when it cannot start there. */
export function runOnExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_runon_title(),
    summary: m.tooltip_runon_summary(),
    sections: [
      { label: m.tooltip_runon_auto(), text: m.tooltip_runon_auto_body() },
      { label: m.tooltip_runon_code(), text: m.tooltip_runon_code_body() },
      { label: m.tooltip_runon_attachments(), text: m.tooltip_runon_attachments_body() },
      { label: m.tooltip_runon_failure(), text: m.tooltip_runon_failure_body() },
    ],
  };
}

/** Where an epic's children run: Automatic (by their labels) or a named machine, what happens on
 *  the other machine, and that an unreachable machine holds the epic. */
export function epicMachineExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_epic_machine_title(),
    summary: m.tooltip_epic_machine_summary(),
    sections: [
      { label: m.tooltip_epic_machine_auto(), text: m.tooltip_epic_machine_auto_body() },
      { label: m.tooltip_epic_machine_fixed(), text: m.tooltip_epic_machine_fixed_body() },
      { label: m.tooltip_epic_machine_followup(), text: m.tooltip_epic_machine_followup_body() },
      { label: m.tooltip_epic_machine_offline(), text: m.tooltip_epic_machine_offline_body() },
    ],
  };
}

/** Requirements read from the task's description (#2773): what was read, and that the chips are
 *  the operator's to correct. */
export function derivedRequirementsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_derive_title(),
    summary: m.tooltip_derive_summary(),
    sections: [
      { label: m.tooltip_derive_reads(), text: m.tooltip_derive_reads_body() },
      { label: m.tooltip_derive_correct(), text: m.tooltip_derive_correct_body() },
    ],
  };
}

/** Why a task runs where it runs (#2772): the reason, what it needed, who decided — in New Task
 *  before it starts and on its session afterwards. */
export function placementExplanation(p: Placement, preview = false): TooltipExplanation {
  return {
    title: m.tooltip_placement_title({ machine: p.target.name }),
    summary: placementReason(p),
    sections: [
      {
        label: m.tooltip_placement_needs(),
        text:
          p.requirements.length > 0
            ? capabilityList(p.requirements)
            : m.tooltip_placement_needs_none(),
      },
      {
        label: m.tooltip_placement_how(),
        text:
          p.mode === "manual" ? m.tooltip_placement_how_manual() : m.tooltip_placement_how_auto(),
      },
      ...(p.load
        ? [
            {
              label: m.placement_load_observed(),
              text: placementLoadObservation(p.target.name, p.load.selectedReport),
            },
            ...(p.load.state === "diverted"
              ? [
                  {
                    label: m.placement_load_preferred(),
                    text: placementLoadObservation(
                      p.load.preferredHost.name,
                      p.load.preferredReport,
                    ),
                  },
                ]
              : []),
            ...(preview && p.mode === "auto"
              ? [{ label: m.placement_load_start(), text: m.placement_load_recheck() }]
              : []),
          ]
        : []),
      { label: m.tooltip_placement_by(), text: p.by.name },
    ],
  };
}

/** That a task never moves on its own (#2775), and where it could run now instead. */
function noFallback(alternatives: readonly SessionHost[] | undefined): string {
  const machines = (alternatives ?? []).map((h) => h.name).join(", ");
  return machines
    ? m.tooltip_waiting_fallback_body({ machines })
    : m.tooltip_waiting_fallback_none();
}

/** A task waiting for the machine it is meant for (#2775): out of reach, or back but blocked —
 *  when it starts, that it never goes elsewhere on its own, and what Cancel and Run on do. */
function waitingExplanation(
  d: Pick<RemoteDispatch, "state" | "host" | "readiness" | "placement" | "alternatives">,
): TooltipExplanation {
  const machine = d.host.name;
  const reason = d.placement ? placementReason(d.placement) : "";
  const fallback = { label: m.tooltip_waiting_fallback(), text: noFallback(d.alternatives) };
  const cancel = {
    label: m.tooltip_dispatch_cancel(),
    text: m.tooltip_waiting_cancel_body({ machine }),
  };
  if (isBlocked(d)) {
    const state = d.readiness?.state;
    const summary =
      state === "missing_capabilities"
        ? m.tooltip_blocked_missing_summary({ machine, list: missingList(d.readiness) })
        : state === "project_missing"
          ? m.tooltip_blocked_project_summary({ machine })
          : m.tooltip_blocked_unreleased_summary({ machine });
    return {
      title: m.tooltip_blocked_title({ machine }),
      summary,
      sections: [
        { label: m.tooltip_blocked_next(), text: m.tooltip_blocked_next_body({ machine }) },
        fallback,
        cancel,
      ],
    };
  }
  const ready = d.readiness?.state === "ready";
  return {
    title: m.tooltip_waiting_title({ machine }),
    summary: ready
      ? m.tooltip_waiting_ready_summary({ machine })
      : m.tooltip_waiting_offline_summary({ machine, reason }),
    sections: [
      ...(ready
        ? []
        : [{ label: m.tooltip_waiting_connection(), text: offlineLabel(d.readiness?.status) }]),
      { label: m.tooltip_waiting_start(), text: m.tooltip_waiting_start_body({ machine }) },
      fallback,
      cancel,
    ],
  };
}

/** A task its machine accepted but holds (#2775): busy there — when it starts, and what Cancel does. */
function heldExplanation(machine: string): TooltipExplanation {
  return {
    title: m.tooltip_held_title({ machine }),
    summary: m.tooltip_held_summary({ machine }),
    sections: [
      { label: m.tooltip_waiting_start(), text: m.tooltip_held_start_body({ machine }) },
      { label: m.tooltip_dispatch_cancel(), text: m.tooltip_held_cancel_body({ machine }) },
      { label: m.tooltip_held_elsewhere(), text: m.tooltip_held_elsewhere_body() },
    ],
  };
}

/** The machine choice's wait (#2775), before a task is submitted: the machine it is meant for is
 *  out of reach, so the task would wait for it. */
export function placementWaitExplanation(p: Placement, wait: PlacementWait): TooltipExplanation {
  const machine = p.target.name;
  return {
    title: m.tooltip_waiting_title({ machine }),
    summary: m.tooltip_waiting_offline_summary({ machine, reason: placementReason(p) }),
    sections: [
      { label: m.tooltip_waiting_connection(), text: offlineLabel(wait.status) },
      { label: m.tooltip_waiting_start(), text: m.tooltip_waiting_start_body({ machine }) },
      { label: m.tooltip_waiting_fallback(), text: noFallback(wait.alternatives) },
    ],
  };
}

/** A task for a connected machine that is not settled: its start is unknown (#2774) — why, what
 *  Shepherd does about it, and what a cancel does — or, once cancelled, what happens until the
 *  machine answers; or it waits for its machine, or is held there (#2775). */
export function remoteDispatchExplanation(
  d: Pick<RemoteDispatch, "state" | "host" | "readiness" | "placement" | "alternatives">,
): TooltipExplanation {
  const machine = d.host.name;
  if (d.state === "waiting") return waitingExplanation(d);
  if (d.state === "held") return heldExplanation(machine);
  if (d.state === "canceling") {
    return {
      title: m.remote_dispatch_canceling(),
      summary: m.tooltip_dispatch_canceling_summary({ machine }),
      sections: [
        { label: m.tooltip_dispatch_until(), text: m.tooltip_dispatch_until_body({ machine }) },
      ],
    };
  }
  return {
    title: m.remote_dispatch_unknown(),
    summary: m.tooltip_dispatch_unknown_summary({ machine }),
    sections: [
      { label: m.tooltip_dispatch_check(), text: m.tooltip_dispatch_check_body({ machine }) },
      { label: m.tooltip_dispatch_once(), text: m.tooltip_dispatch_once_body({ machine }) },
      { label: m.tooltip_dispatch_cancel(), text: m.tooltip_dispatch_cancel_body({ machine }) },
    ],
  };
}

/** A session mirrored from a connected machine (#2762): where it runs, the state of the link, and
 *  why its actions are not offered here. Shared by the machine badge and every disabled action. */
export function remoteSessionExplanation(
  host: SessionHost,
  connection: SessionConnection,
  nowMs: number,
): TooltipExplanation {
  const machine = host.name;
  return {
    title: m.remote_runs_on({ machine }),
    summary: m.tooltip_remote_summary({ machine, platform: platformName(host.platform) }),
    sections: [
      {
        label: m.tooltip_remote_connection(),
        text:
          connection.state === "connected"
            ? m.tooltip_remote_connected_body()
            : m.tooltip_remote_disconnected_body({
                machine,
                time: lastKnownLabel(connection.since, nowMs),
              }),
      },
      { label: m.tooltip_remote_actions(), text: m.tooltip_remote_forwarded_body({ machine }) },
    ],
  };
}

/** What a connected machine reports about one of its sessions (#2762): the task and where it
 *  works. The hover panel on the detail's designator, as the Viewport's meta popover is locally;
 *  why it runs on that machine is the status bar's, so it is not repeated here. */
export function remoteFactsExplanation(
  session: Pick<
    MirroredSession,
    | "name"
    | "status"
    | "prompt"
    | "repoPath"
    | "branch"
    | "baseBranch"
    | "baseCommit"
    | "sandboxDegraded"
    | "host"
  >,
): TooltipExplanation {
  return {
    title: session.name,
    summary: m.remote_runs_on({ machine: session.host.name }),
    sections: [
      { label: m.remote_detail_status(), text: statusLabel(session.status) },
      { label: m.remote_detail_task(), text: session.prompt, full: true },
      { label: m.remote_detail_repo(), text: basename(session.repoPath) },
      { label: m.remote_detail_branch(), text: session.branch ?? session.baseBranch },
      ...(session.baseCommit
        ? [
            {
              label: m.remote_detail_base(),
              text: `${session.baseBranch} @ ${session.baseCommit.slice(0, 7)}`,
            },
          ]
        : []),
      ...(session.sandboxDegraded
        ? [{ label: m.remote_detail_sandbox(), text: m.session_sandbox_degraded_label() }]
        : []),
    ],
  };
}

/** Backlog bootstrap checklist (#3112): how the phases advance and who starts each step. */
export function bootstrapSequencerExplanation(): TooltipExplanation {
  return {
    title: m.bootstrap_checklist_title(),
    summary: m.tooltip_bootstrap_seq_summary(),
    sections: [
      { label: m.tooltip_bootstrap_seq_advance(), text: m.tooltip_bootstrap_seq_advance_body() },
      { label: m.tooltip_bootstrap_seq_start(), text: m.tooltip_bootstrap_seq_start_body() },
      { label: m.tooltip_bootstrap_exit(), text: m.tooltip_bootstrap_exit_body() },
    ],
  };
}

/** Project bootstrap (#3105): what the hold stops, when it ends, what the override costs. */
export function bootstrapExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_bootstrap_title(),
    summary: m.tooltip_bootstrap_summary(),
    sections: [
      { label: m.tooltip_bootstrap_hold(), text: m.tooltip_bootstrap_hold_body() },
      { label: m.tooltip_bootstrap_exit(), text: m.tooltip_bootstrap_exit_body() },
      { label: m.tooltip_bootstrap_override(), text: m.tooltip_bootstrap_override_body() },
    ],
  };
}

/** An epic child's ready PR waits because the epic run is stopped (#2735): the hold, what moves it,
 *  and what that costs. `leadEpic` is the paused epic leading the repo, when one does; the child
 *  tally comes from the live epic and is left out when that is not loaded. */
export function epicRunStoppedExplanation(p: {
  pr: number | null;
  epic: number;
  leadEpic: number | null;
  integrated?: number;
  total?: number;
}): TooltipExplanation {
  const pr = p.pr ?? 0;
  const status =
    p.leadEpic === p.epic
      ? m.tooltip_epic_stopped_status_paused()
      : m.tooltip_epic_stopped_status_stopped();
  const state =
    p.integrated != null && p.total != null
      ? m.tooltip_epic_stopped_state_body_count({
          epic: p.epic,
          status,
          integrated: p.integrated,
          total: p.total,
        })
      : m.tooltip_epic_stopped_state_body({ epic: p.epic, status });
  return {
    title: m.tooltip_epic_stopped_title(),
    summary:
      p.leadEpic != null
        ? m.tooltip_epic_stopped_summary_lead({ pr, lead: p.leadEpic })
        : m.tooltip_epic_stopped_summary({ pr, epic: p.epic }),
    sections: [
      { label: m.tooltip_epic_stopped_state(), text: state },
      {
        label: m.tooltip_epic_stopped_next(),
        text:
          p.leadEpic != null
            ? m.tooltip_epic_stopped_next_resume({ lead: p.leadEpic })
            : m.tooltip_epic_stopped_next_start(),
      },
      { label: m.tooltip_epic_stopped_cost(), text: m.tooltip_epic_stopped_cost_body() },
    ],
  };
}

/** The rail's "Merge into epic" button (#2735): where the PR lands, and that the run stays put. */
export function mergeIntoEpicExplanation(p: {
  branch: string;
  stopped: boolean;
}): TooltipExplanation {
  return {
    title: m.gitrail_merge_into_epic_tip_title(),
    summary: m.gitrail_merge_into_epic_tip_summary({ branch: p.branch }),
    sections: [
      {
        label: m.gitrail_merge_into_epic_tip_target(),
        text: m.gitrail_merge_into_epic_tip_target_body(),
      },
      ...(p.stopped
        ? [
            {
              label: m.gitrail_merge_into_epic_tip_run(),
              text: m.gitrail_merge_into_epic_tip_run_body(),
            },
          ]
        : []),
    ],
  };
}

/** The merge row's artifact link (#3876): which artifact, how current, and that opening it shares
 *  nothing. `title` is agent data (plain text); `updated` is the already formatted age. */
export function artifactLinkExplanation(p: {
  title: string;
  versions: number;
  updated: string;
}): TooltipExplanation {
  return {
    title: m.artifactrow_label(),
    summary: p.title,
    sections: [
      {
        label: m.prrow_artifact_tip_status_label(),
        text: m.prrow_artifact_tip_status({ n: p.versions, when: p.updated }),
      },
      { label: m.prrow_artifact_tip_open_label(), text: m.prrow_artifact_tip_open() },
    ],
  };
}

/** Operator schedules (#3469): what fires, catch-up, overlap. */
export function schedulesExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_schedules_title(),
    summary: m.tooltip_schedules_summary(),
    sections: [
      { label: m.tooltip_schedules_catchup(), text: m.tooltip_schedules_catchup_body() },
      { label: m.tooltip_schedules_overlap(), text: m.tooltip_schedules_overlap_body() },
      { label: m.tooltip_schedules_attended(), text: m.tooltip_schedules_attended_body() },
      { label: m.schedules_limit_section(), text: m.schedules_limit_policy_overview() },
    ],
  };
}

/** The session console's keyboard shortcuts (the steer row's ⌘K key) — one parallel list. */
export function keyboardHintsExplanation(isMac: boolean, showEnter: boolean): TooltipExplanation {
  const rows = [
    m.viewport_type_steer_hint(),
    m.viewport_detach_hint(),
    m.viewport_select_hint({ key: isMac ? "⌥" : "⇧" }),
    m.viewport_keynav_hint(),
    m.viewport_commandbar_hint({ key: isMac ? "⌘K" : "Ctrl+K" }),
    ...(showEnter ? [m.viewport_keynav_enter_hint()] : []),
  ];
  return {
    title: m.viewport_hints_title(),
    summary: m.viewport_hints_summary(),
    sections: [
      { label: m.viewport_hints_section(), text: "", rows: rows.map((text) => ({ text })) },
    ],
  };
}

export function scheduleUsageLimitExplanation(limit: ScheduleUsageLimit): TooltipExplanation {
  return {
    title: m.schedules_limit_section(),
    summary: usageLimitChip(limit),
    sections: [
      {
        label: m.schedules_limit_policy(),
        text:
          limit.onMismatch === "wait"
            ? m.schedules_limit_policy_wait()
            : limit.onMismatch === "otherProvider"
              ? m.schedules_limit_policy_other()
              : m.schedules_limit_policy_body(),
      },
      ...(limit.onMismatch === "wait" || limit.onMismatch === "otherProvider"
        ? [
            { label: m.schedules_run_now(), text: m.schedules_limit_manual_policy() },
            {
              label: m.schedules_limit_capacity_title(),
              text: m.schedules_limit_capacity_policy(),
            },
          ]
        : []),
    ],
  };
}

export function schedulePauseExplanation(resumeAt: number | null): TooltipExplanation {
  return {
    title: m.schedule_pause_title(),
    summary: m.schedules_pause_hint(),
    sections: [
      {
        label: m.schedule_pause_resume_label(),
        text:
          resumeAt == null
            ? m.schedule_pause_unknown_reset()
            : m.schedule_pause_resume({ when: schedulePauseWhen(resumeAt) }),
      },
      { label: m.schedule_pause_takeover_label(), text: m.schedule_pause_takeover() },
    ],
  };
}

export function scheduleBudgetExplanation(): TooltipExplanation {
  return {
    title: m.schedules_budget_toggle(),
    summary: m.schedules_budget_takeover(),
    sections: [{ label: m.schedules_budget_input(), text: m.schedules_budget_measure() }],
  };
}

/** Settings → Machines (#3967): what using a machine's steers and repo emojis here means. Names no
 *  machine: the tooltip body stays in the DOM, and the row already says which one. */
export function settingsSourceExplanation(): TooltipExplanation {
  return {
    title: m.settings_machines_source_tip_title(),
    summary: m.settings_machines_source_tip_summary(),
    sections: [
      {
        label: m.settings_machines_source_tip_what(),
        text: m.settings_machines_source_tip_what_text(),
      },
      {
        label: m.settings_machines_source_tip_matching(),
        text: m.settings_machines_source_tip_matching_text(),
      },
      {
        label: m.settings_machines_source_tip_offline(),
        text: m.settings_machines_source_tip_offline_text(),
      },
      {
        label: m.settings_machines_source_tip_own(),
        text: m.settings_machines_source_tip_own_text(),
      },
    ],
  };
}

/** The automation panel's persistence boundary. */
export function automationLayersExplanation(): TooltipExplanation {
  return {
    title: m.automation_layers_explanation_title(),
    summary: m.automation_layers_explanation_summary(),
    sections: [
      {
        label: m.automation_layers_explanation_rules(),
        text: m.automation_layers_explanation_rules_body(),
      },
      {
        label: m.automation_layers_explanation_machine(),
        text: m.automation_layers_explanation_machine_body(),
      },
    ],
  };
}

export function leitrechnerExplanation(): TooltipExplanation {
  return {
    title: m.gloss_leitrechner_term(),
    summary: m.automation_layers_remote(),
    sections: [
      { label: m.automation_layers_leader(), text: m.automation_layers_offline() },
      { label: m.automation_layers_local_title(), text: m.automation_layers_running() },
    ],
  };
}

/** Repo settings → Review → "Review feedback" (#4126): what counts, the four modes, the cap. */
export function reviewFeedbackModeExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_review_feedback_title(),
    summary: m.tooltip_review_feedback_summary(),
    sections: [
      { label: m.tooltip_review_feedback_counts(), text: m.tooltip_review_feedback_counts_body() },
      {
        label: m.tooltip_review_feedback_modes(),
        text: "",
        rows: [
          { text: m.tooltip_review_feedback_mode_off() },
          { text: m.tooltip_review_feedback_mode_manual() },
          { text: m.tooltip_review_feedback_mode_autopilot() },
          { text: m.tooltip_review_feedback_mode_always() },
        ],
      },
      { label: m.tooltip_review_feedback_cap(), text: m.tooltip_review_feedback_cap_body() },
    ],
  };
}

/** Repo settings → Review → "Review bots" (#4126): which bot accounts match, and the preset. */
export function reviewFeedbackBotsExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_review_bots_title(),
    summary: m.tooltip_review_bots_summary(),
    sections: [
      { label: m.tooltip_review_bots_match(), text: m.tooltip_review_bots_match_body() },
      { label: m.tooltip_review_bots_default(), text: m.tooltip_review_bots_default_body() },
    ],
  };
}

/** Repo settings → Review → "Resolve addressed threads" (#4139): what Shepherd posts, when, under
 *  whose name, and why a running session needs a resume first. */
export function reviewFeedbackResolveExplanation(): TooltipExplanation {
  return {
    title: m.tooltip_review_resolve_title(),
    summary: m.tooltip_review_resolve_summary(),
    sections: [
      { label: m.tooltip_review_resolve_what(), text: m.tooltip_review_resolve_what_body() },
      { label: m.tooltip_review_resolve_when(), text: m.tooltip_review_resolve_when_body() },
      { label: m.tooltip_review_resolve_cost(), text: m.tooltip_review_resolve_cost_body() },
      { label: m.tooltip_review_resolve_resume(), text: m.tooltip_review_resolve_resume_body() },
    ],
  };
}

/** The Herd card's / git rail's "N review comments" chip (#4126): whose comments wait, why, and —
 *  when the rolling cap hit — that automatic sending paused. */
export function reviewFeedbackBadgeExplanation(
  count: number,
  autoPaused: boolean,
): TooltipExplanation {
  return {
    title: m.tooltip_review_comments_title(),
    summary:
      count === 1
        ? m.tooltip_review_comments_summary_one()
        : m.tooltip_review_comments_summary_other({ count }),
    sections: [
      { label: m.tooltip_review_comments_from(), text: m.tooltip_review_comments_from_body() },
      ...(autoPaused
        ? [
            {
              label: m.tooltip_review_comments_paused(),
              text: m.tooltip_review_comments_paused_body(),
            },
          ]
        : []),
    ],
    footer: [m.tooltip_review_comments_click()],
  };
}

/** Hover explanation for the Claude Ship badge (#4145): what Claude Ship is doing on the PR,
 *  then what Shepherd does about it. Rows are the three parts, absent checks omitted.
 *  `deferring` (#4146) adds why Shepherd's rebase / CI-fix steers are paused. */
export function claudeShipExplanation(
  signal: ClaudeShipSignal,
  deferring = false,
): TooltipExplanation {
  const rows: TooltipRow[] = [
    signal.stewardWatching
      ? { text: m.tooltip_claude_ship_steward_watching(), tone: "warn" }
      : { text: m.tooltip_claude_ship_steward_idle(), tone: "idle" },
  ];
  if (signal.codeReview) rows.push(claudeCodeReviewRow(signal.codeReview));
  if (signal.approvals) rows.push(claudeApprovalsRow(signal.approvals));
  return {
    title: m.tooltip_claude_ship_title(),
    summary: m.tooltip_claude_ship_summary(),
    sections: [
      { label: m.tooltip_claude_ship_doing(), text: "", rows },
      { label: m.tooltip_claude_ship_shepherd(), text: m.tooltip_claude_ship_shepherd_body() },
      ...(deferring
        ? [
            {
              label: m.tooltip_claude_ship_deferring(),
              text: m.tooltip_claude_ship_deferring_body(),
            },
          ]
        : []),
    ],
  };
}

function claudeCodeReviewRow(state: ChecksState): TooltipRow {
  if (state === "pending") return { text: m.tooltip_claude_ship_review_running(), tone: "run" };
  if (state === "success") return { text: m.tooltip_claude_ship_review_passed(), tone: "ok" };
  if (state === "failure") return { text: m.tooltip_claude_ship_review_failed(), tone: "fail" };
  return { text: m.tooltip_claude_ship_review_done(), tone: "idle" };
}

function claudeApprovalsRow(state: ChecksState): TooltipRow {
  if (state === "pending" || state === "failure")
    return { text: m.tooltip_claude_ship_approvals_waiting(), tone: "warn" };
  if (state === "success") return { text: m.tooltip_claude_ship_approvals_ok(), tone: "ok" };
  return { text: m.tooltip_claude_ship_approvals_observe(), tone: "idle" };
}

/** Why Claude's Artifact tool is off in a session and what enabling it costs (#4293). */
export function artifactTrimExplanation(): TooltipExplanation {
  return {
    title: m.artifact_access_title(),
    summary: m.tooltip_artifact_summary(),
    sections: [
      { label: m.tooltip_artifact_restart_label(), text: m.tooltip_artifact_restart() },
      { label: m.tooltip_artifact_cost_label(), text: m.tooltip_artifact_cost() },
      { label: m.tooltip_artifact_permissions_label(), text: m.tooltip_artifact_permissions() },
      { label: m.tooltip_scope(), text: m.tooltip_artifact_scope() },
    ],
  };
}

/** Repo-defined agent config (#4596): where the repo's hooks and MCP servers run, why the trusted
 *  tier matters, and what to do about it. */
export function repoAgentConfigExplanation(): TooltipExplanation {
  return {
    title: m.repoagentcfg_heading(),
    summary: m.repoagentcfg_tip_summary(),
    sections: [
      { label: m.repoagentcfg_tip_runs_label(), text: m.repoagentcfg_tip_runs() },
      { label: m.repoagentcfg_tip_trusted_label(), text: m.repoagentcfg_tip_trusted() },
      { label: m.repoagentcfg_tip_action_label(), text: m.repoagentcfg_tip_action() },
    ],
    footer: [m.repoagentcfg_tip_footer()],
  };
}
