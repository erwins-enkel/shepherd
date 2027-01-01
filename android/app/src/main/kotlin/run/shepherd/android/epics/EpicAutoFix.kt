package run.shepherd.android.epics

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.EpicAutoBlockerCause
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixCheck
import run.shepherd.android.api.models.EpicAutoFixOption
import run.shepherd.android.api.models.EpicAutoFixOptionChanges
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** The repository's drain holds an epic because of its sandbox, its CLI or the server's machine (`IOSEpicRowHalt.swift`). */
data class EpicHalt(val reason: String, val detail: String) {
    companion object {
        val reasons =
            setOf(
                "sandbox_interactive",
                "sandbox_provider_unconfined",
                "sandbox_backend_unavailable",
                "sandbox_egress_unavailable",
            )

        fun of(drain: DrainStatus?, parent: Long): EpicHalt? =
            drain?.reason?.takeIf { drain.epicParent == parent && it in reasons }?.let { EpicHalt(it, drain.detail.orEmpty()) }
    }
}

/** What keeps an epic from starting on its own, and the ways out the server offers (`IOSEpicAutoFix.swift`, `epic-auto-fix.ts`). */
object EpicAutoFix {
    data class Cause(
        val scope: Words,
        val text: Words,
        /** Said where no setting helps. */
        val help: Words?,
    )

    data class Check(val ok: Boolean, val text: Words)

    data class Option(
        val id: EpicAutoFixOption.Id,
        val enabled: Boolean,
        val title: Words,
        /** What it changes: the repository, this epic, or both. */
        val place: Words,
        val body: Words?,
        val change: Words?,
        val risk: Words?,
        /** What is fine with one that can be chosen, and what is missing for one that can't. */
        val checks: List<Check>,
        val disabledWhy: Words?,
    )

    private fun cli(provider: String): Words =
        when (provider) {
            "claude" -> words(R.string.agent_provider_claude)
            "codex" -> words(R.string.agent_provider_codex)
            else -> Words.Plain(provider)
        }

    private fun profile(profile: SandboxProfile): Words =
        when (profile) {
            SandboxProfile.trusted -> words(R.string.epic_autofix_profile_trusted)
            SandboxProfile.standard -> words(R.string.epic_autofix_profile_standard)
            SandboxProfile.autonomous -> words(R.string.epic_autofix_profile_autonomous)
            SandboxProfile.unknown_default_open_api -> Words.Plain("?")
        }

    /** Nothing is offered whose effect this app can't name. */
    private fun offered(option: EpicAutoFixOption): Boolean =
        option.enabled &&
            option.id != EpicAutoFixOption.Id.unknown_default_open_api &&
            option.changes.sandboxProfile != SandboxProfile.unknown_default_open_api &&
            option.changes.agentProvider != AgentProvider.unknown_default_open_api

    fun cause(cause: EpicAutoBlockerCause): Cause {
        fun both(what: Words, @StringRes why: Int) = listOf(what, words(why)).joined(" ")
        return Cause(
            scope =
                when (cause.scope) {
                    EpicAutoBlockerCause.Scope.repo -> words(R.string.epic_autofix_scope_repo)
                    EpicAutoBlockerCause.Scope.epic -> words(R.string.epic_autofix_scope_epic)
                    EpicAutoBlockerCause.Scope.host -> words(R.string.epic_autofix_scope_host)
                    EpicAutoBlockerCause.Scope.unknown_default_open_api -> Words.Plain("?")
                },
            text =
                when (cause.code) {
                    EpicAutoBlockerCause.Code.sandbox_interactive ->
                        both(words(R.string.epic_autofix_cause_interactive_what), R.string.epic_autofix_cause_interactive_why)
                    EpicAutoBlockerCause.Code.sandbox_provider_unconfined ->
                        both(words(R.string.epic_autofix_cli, cli(cause.detail)), R.string.epic_autofix_cause_provider_why)
                    EpicAutoBlockerCause.Code.sandbox_backend_unavailable ->
                        both(words(R.string.epic_autofix_cause_backend_what), R.string.epic_autofix_cause_backend_why)
                    EpicAutoBlockerCause.Code.sandbox_egress_unavailable ->
                        both(words(R.string.epic_autofix_cause_egress_what), R.string.epic_autofix_cause_egress_why)
                    EpicAutoBlockerCause.Code.unknown_default_open_api -> words(R.string.epic_autofix_cause_other)
                },
            help = words(R.string.tooltip_autofix_scope_host_body).takeIf { cause.scope == EpicAutoBlockerCause.Scope.host },
        )
    }

    /** [repo] is the repository whose sandbox it sets. */
    fun option(option: EpicAutoFixOption, all: EpicAutoBlockers, repo: String): Option {
        val enabled = offered(option)
        val changes = option.changes
        // The CLI that runs without a sandbox: Trusted keeps it, the others replace it.
        val cli =
            all.causes.firstOrNull { it.code == EpicAutoBlockerCause.Code.sandbox_provider_unconfined }?.let { cli(it.detail) }
        val trusted = changes.sandboxProfile == SandboxProfile.trusted
        val onlyWay = all.options.count(::offered) == 1
        val to = changes.agentProvider?.let { cli(it.value) }
        return Option(
            id = option.id,
            enabled = enabled,
            title = title(option),
            place =
                when {
                    to == null -> words(R.string.epic_autofix_where_repo, repo)
                    changes.sandboxProfile != null -> words(R.string.epic_autofix_where_both)
                    else -> words(R.string.epic_autofix_where_epic)
                },
            body =
                when {
                    !enabled -> null
                    trusted && onlyWay -> words(R.string.epic_autofix_body_only_way)
                    trusted -> cli?.let { words(R.string.epic_autofix_body_keeps_cli, it) }
                    to != null -> words(R.string.epic_autofix_body_confined)
                    else ->
                        listOf(words(R.string.epic_autofix_body_confined), words(R.string.epic_autofix_body_nothing_else)).joined(" ")
                },
            change =
                if (!enabled || to == null || cli == null) null
                else listOf(words(R.string.epic_autofix_changes_label), words(R.string.epic_autofix_change_cli, cli, to)).joined(" "),
            risk = words(R.string.epic_autofix_risk_trusted, repo).takeIf { enabled && trusted },
            checks =
                // That the CLI is the reason is already said as such.
                if (option.why == EpicAutoFixOption.Why.cli) emptyList()
                else option.checks.filter { enabled || !it.ok }.mapNotNull { check -> text(check)?.let { Check(check.ok, words(it)) } },
            disabledWhy =
                if (enabled) null
                else
                    when (option.why) {
                        EpicAutoFixOption.Why.cli ->
                            words(R.string.epic_autofix_disabled_cli, cli ?: words(R.string.agent_provider_codex))
                        EpicAutoFixOption.Why.bwrap,
                        EpicAutoFixOption.Why.egress -> words(R.string.epic_autofix_disabled_host)
                        EpicAutoFixOption.Why.remote_https -> words(R.string.epic_autofix_disabled_remote)
                        EpicAutoFixOption.Why.unknown_default_open_api,
                        null -> words(R.string.epic_autofix_disabled_other)
                    },
        )
    }

    private fun title(option: EpicAutoFixOption): Words {
        val changes = option.changes
        if (option.why == EpicAutoFixOption.Why.cli && changes.agentProvider == null)
            return words(R.string.epic_autofix_title_autonomous_only)
        return listOfNotNull(
                changes.sandboxProfile?.let { words(R.string.epic_autofix_title_sandbox, profile(it)) },
                changes.agentProvider?.let { words(R.string.epic_autofix_cli, cli(it.value)) },
            )
            .ifEmpty { listOf(Words.Plain(option.id.value)) }
            .joined(" + ")
    }

    @StringRes
    private fun text(check: EpicAutoFixCheck): Int? =
        when (check.id) {
            EpicAutoFixCheck.Id.bwrap -> if (check.ok) R.string.epic_autofix_check_bwrap_ok else R.string.epic_autofix_check_bwrap_fail
            EpicAutoFixCheck.Id.egress ->
                if (check.ok) R.string.epic_autofix_check_egress_ok else R.string.epic_autofix_check_egress_fail
            EpicAutoFixCheck.Id.remote_https ->
                if (check.ok) R.string.epic_autofix_check_remote_ok else R.string.epic_autofix_check_remote_fail
            EpicAutoFixCheck.Id.cli,
            EpicAutoFixCheck.Id.unknown_default_open_api -> null
        }

    /** What applying it sets. */
    fun effect(changes: EpicAutoFixOptionChanges, repo: String): Words =
        listOfNotNull(
                changes.sandboxProfile?.let { words(R.string.epic_autofix_done_sandbox, repo, profile(it)) },
                changes.agentProvider?.let { words(R.string.epic_autofix_done_cli, cli(it.value)) },
            )
            .joined(" ")

    /** What the operator picked as long as it is offered, else what the server suggests. */
    fun selected(blockers: EpicAutoBlockers, picked: EpicAutoFixOption.Id?): EpicAutoFixOption? {
        val enabled = blockers.options.filter(::offered)
        return enabled.firstOrNull { it.id == picked } ?: enabled.firstOrNull { it.id.value == blockers.preselect }
    }

    /**
     * What the list says about a halted epic. Until [blockers] were read the drain's own reason has to do. Null
     * once nothing is left of it.
     */
    fun short(halt: EpicHalt?, blockers: EpicAutoBlockers?): Words? {
        if (halt == null) return null
        val causes = blockers?.causes?.map { it.code.value to it.detail } ?: listOf(halt.reason to halt.detail)
        if (causes.isEmpty()) return null
        return causes
            .map { (code, detail) ->
                when (code) {
                    "sandbox_interactive" -> words(R.string.epic_autofix_short_interactive)
                    "sandbox_provider_unconfined" -> words(R.string.epic_autofix_short_provider, cli(detail))
                    "sandbox_backend_unavailable" -> words(R.string.epic_autofix_short_backend)
                    "sandbox_egress_unavailable" -> words(R.string.epic_autofix_short_egress)
                    else -> words(R.string.epic_autofix_short_other)
                }
            }
            .joined(" ")
    }
}
