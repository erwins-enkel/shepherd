package run.shepherd.android.epics

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.server.BaseHold

/**
 * Why an epic doesn't get on, and only the ways out that exist for it (`IOSEpicHold.swift`, `epic-hold.ts`).
 * What a sandbox setting holds is in [EpicHalt].
 */
data class EpicHold(
    val code: String,
    val scope: Scope,
    val tone: Tone,
    /** What is at fault. */
    val what: Words,
    /** The short form for the list. */
    val text: Words,
    val detail: Words,
    val actions: List<Action>,
) {
    enum class Scope(@StringRes val label: Int) {
        Repo(R.string.epic_autofix_scope_repo),
        Run(R.string.epic_autofix_scope_run),
        Epic(R.string.epic_autofix_scope_epic),
    }

    /** It stands still, or it waits for the operator. */
    enum class Tone {
        Halt, Wait
    }

    sealed interface Action {
        data object OverrideBootstrap : Action

        data object LiftUsage : Action

        data object ResolveBase : Action

        data class ContinueBase(val hold: BaseHold) : Action

        data class OpenSession(val id: String) : Action

        data object Approve : Action

        data class ReleaseClaim(val issue: Long) : Action
    }

    companion object {
        /** Null while the repository's drain doesn't hold this very epic. */
        fun of(drain: DrainStatus?, parent: Long): EpicHold? {
            val reason = drain?.reason?.takeIf { it.isNotEmpty() } ?: return null
            if (drain.epicParent != parent || reason in EpicHalt.reasons) return null
            val detail = drain.detail.orEmpty()
            fun hold(
                @StringRes what: Int,
                text: Words,
                full: Words,
                actions: List<Action>,
                scope: Scope = Scope.Epic,
                tone: Tone = Tone.Halt,
            ) = EpicHold(reason, scope, tone, words(what), text, full, actions)
            fun agent(@StringRes text: Int, @StringRes full: Int) =
                hold(
                    R.string.epic_rowhold_agent_what,
                    words(text, detail),
                    words(full, detail),
                    listOfNotNull(session(drain, detail)?.let(Action::OpenSession)),
                )
            /** One with a single text. */
            fun plain(text: Words, actions: List<Action> = emptyList()) =
                hold(R.string.native_ios_epic_hold_unknown_what, text, text, actions)
            return when (reason) {
                "bootstrap_incomplete" -> {
                    val missing = named(detail, foundations)
                    hold(
                        R.string.epic_rowhold_bootstrap_what,
                        words(R.string.epic_rowhold_bootstrap_text, missing),
                        words(R.string.epic_hold_bootstrap_incomplete, missing),
                        listOf(Action.OverrideBootstrap),
                        Scope.Repo,
                    )
                }
                "usage" -> {
                    val text = words(R.string.epic_rowhold_usage_text)
                    hold(R.string.epic_rowhold_usage_what, text, text, listOf(Action.LiftUsage), Scope.Run)
                }
                "epic_base_conflict" ->
                    hold(
                        R.string.epic_rowhold_base_what,
                        words(R.string.epic_rowhold_conflict_text, detail),
                        words(R.string.epic_hold_epic_base_conflict, detail),
                        listOf(Action.ResolveBase, Action.ContinueBase(BaseHold.Base)),
                    )
                "epic_base_stale" ->
                    hold(
                        R.string.epic_rowhold_base_what,
                        words(R.string.epic_rowhold_stale_text, detail),
                        words(R.string.epic_hold_epic_base_stale, detail),
                        listOf(Action.ContinueBase(BaseHold.Base)),
                    )
                "epic_predecessor_unlanded" ->
                    hold(
                        R.string.epic_rowhold_predecessor_what,
                        words(R.string.epic_rowhold_predecessor_text, detail),
                        words(R.string.epic_hold_epic_predecessor_unlanded, detail),
                        listOf(Action.ContinueBase(BaseHold.Predecessor)),
                    )
                "blocked" -> agent(R.string.epic_rowhold_blocked_text, R.string.epic_hold_blocked)
                "changes_requested" -> agent(R.string.epic_rowhold_changes_text, R.string.epic_hold_changes)
                "error" -> agent(R.string.epic_rowhold_error_text, R.string.epic_hold_error)
                "awaiting_approval" ->
                    hold(
                        R.string.epic_rowhold_approval_what,
                        words(R.string.epic_rowhold_approval_text, detail),
                        words(R.string.epic_hold_awaiting_approval, detail),
                        listOf(Action.Approve),
                        tone = Tone.Wait,
                    )
                "epic_claim_orphaned" ->
                    hold(
                        R.string.epic_rowhold_claim_what,
                        words(R.string.epic_rowhold_claim_text, detail),
                        words(R.string.epic_hold_epic_claim_orphaned, detail),
                        listOfNotNull(detail.toLongOrNull()?.takeIf { it > 0 }?.let(Action::ReleaseClaim)),
                    )
                "epic_unreadable" -> plain(words(R.string.epic_hold_epic_unreadable))
                "epic_base_unavailable" -> plain(words(R.string.epic_hold_epic_base_unavailable, detail))
                "target_repo_drain_off" -> plain(words(R.string.epic_hold_target_repo_drain_off, detail))
                "credits" -> plain(words(R.string.drain_paused_credits))
                "memory_pressure" -> plain(words(R.string.drain_paused_memory))
                // The server doesn't call the next five paused, but no child starts.
                "machine_offline" -> plain(words(R.string.epic_hold_machine_offline, detail))
                "machine_unfit" -> plain(words(R.string.epic_hold_machine_unfit, detail))
                "no_suitable_machine" -> plain(words(R.string.epic_hold_no_suitable_machine, named(detail, capabilities)))
                "machine_stacked" -> plain(words(R.string.epic_hold_machine_stacked, detail))
                "awaiting_signoff" ->
                    plain(
                        words(R.string.epic_hold_awaiting_signoff, detail),
                        listOfNotNull(session(drain, detail)?.let(Action::OpenSession)),
                    )
                // One this app doesn't know is explained as long as it stops the run. Full slots and nothing to start don't.
                else -> if (drain.paused) plain(words(R.string.native_ios_epic_hold_unknown_text, reason)) else null
            }
        }

        /** The session the drain calls [desig], on the server or machine whose drain it is. */
        private fun session(drain: DrainStatus, desig: String): String? {
            val summary = drain.runSummary?.takeIf { desig.isNotEmpty() } ?: return null
            return (summary.slots.holders + summary.landingRepairs.orEmpty())
                .firstOrNull { it.desig == desig && it.host == null }
                ?.sessionId
        }

        private val foundations =
            mapOf(
                "readiness_pending" to R.string.readiness_gf_pending,
                "stack_pinned" to R.string.readiness_gf_stack_pinned_title,
                "scaffold_builds" to R.string.readiness_gf_scaffold_builds_title,
                "ci_on_main" to R.string.readiness_gf_ci_on_main_title,
                "hooks_pre_push" to R.string.readiness_gf_hooks_pre_push_title,
                "dead_code_audit" to R.string.readiness_g_dead_code_audit_title,
                "forge_settings" to R.string.readiness_forge_heading,
                "prd" to R.string.readiness_gf_prd_title,
                "design_export" to R.string.readiness_gf_design_export_title,
                "foundation_decisions" to R.string.readiness_gf_foundation_decisions_title,
                "issue_templates" to R.string.readiness_g_issue_templates_title,
                "env_schema" to R.string.readiness_g_env_schema_title,
                "dependency_automation" to R.string.readiness_g_dependency_automation_title,
            )

        /** What a machine can have (`CAPABILITY` in the web app's `machines.ts`). */
        private val capabilities =
            mapOf(
                "platform:linux" to R.string.settings_machines_platform_linux,
                "platform:macos" to R.string.settings_machines_platform_macos,
                "platform:windows" to R.string.settings_machines_platform_windows,
                "xcode" to R.string.settings_machines_cap_xcode,
                "sdk:macos" to R.string.settings_machines_cap_sdk_macos,
                "sdk:ios" to R.string.settings_machines_cap_sdk_ios,
                "ios-simulator" to R.string.settings_machines_cap_ios_simulator,
                "android-sdk" to R.string.settings_machines_cap_android_sdk,
                "agent:claude" to R.string.settings_machines_cap_agent_claude,
                "agent:codex" to R.string.settings_machines_cap_agent_codex,
                "sandbox:trusted" to R.string.settings_machines_cap_sandbox_trusted,
                "sandbox:standard" to R.string.settings_machines_cap_sandbox_standard,
                "sandbox:autonomous" to R.string.settings_machines_cap_sandbox_autonomous,
            )

        /** The list in [detail] in words. What isn't in [names], such as a phase, stays as the server wrote it. */
        private fun named(detail: String, names: Map<String, Int>): Words =
            detail
                .split(',')
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .map { part -> names[part]?.let { words(it) } ?: Words.Plain(part) }
                .joined(", ")
    }
}

@StringRes
fun label(action: EpicHold.Action): Int =
    when (action) {
        EpicHold.Action.OverrideBootstrap -> R.string.automation_bootstrap_override
        EpicHold.Action.LiftUsage -> R.string.epic_rowhold_usage_lift
        EpicHold.Action.ResolveBase -> R.string.epic_rowhold_resolve
        is EpicHold.Action.ContinueBase -> R.string.epic_base_continue
        is EpicHold.Action.OpenSession -> R.string.epic_run_open_session
        EpicHold.Action.Approve -> R.string.epic_rowhold_approve
        is EpicHold.Action.ReleaseClaim -> R.string.epic_rowhold_claim_release
    }
