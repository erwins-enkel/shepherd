package run.shepherd.android.machines

import java.util.Locale
import run.shepherd.android.R
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.DispatchReadiness
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.HostLoadReport
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.Placement
import run.shepherd.android.api.models.PlacementLoad
import run.shepherd.android.api.models.PlacementWait
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RemoteDispatchState
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** What a tap on an ⓘ explains. */
data class Explanation(val title: Words, val summary: Words, val sections: List<Section> = emptyList()) {
    data class Section(val label: Words, val text: Words)
}

private fun section(label: Int, text: Words) = Explanation.Section(words(label), text)

private fun section(label: Int, text: Int, vararg arguments: Any) = section(label, words(text, *arguments))

/**
 * The machine choice in words (`PlacementCopy.swift`). The server decides and reports why; this only says it.
 * Unlike on the web no machine is "this machine": the phone isn't one of them.
 */
object MachineWords {
    /** What a task can ask for. Windows is not released for tasks. */
    val requirementOptions: List<Capability> =
        Capability.entries - setOf(Capability.platformColonWindows, Capability.unknown_default_open_api)

    fun capability(id: String): Words =
        when (Capability.decode(id)) {
            Capability.platformColonLinux -> words(R.string.settings_machines_platform_linux)
            Capability.platformColonMacos -> words(R.string.settings_machines_platform_macos)
            Capability.platformColonWindows -> words(R.string.settings_machines_platform_windows)
            Capability.xcode -> words(R.string.settings_machines_cap_xcode)
            Capability.sdkColonMacos -> words(R.string.settings_machines_cap_sdk_macos)
            Capability.sdkColonIos -> words(R.string.settings_machines_cap_sdk_ios)
            Capability.iosMinusSimulator -> words(R.string.settings_machines_cap_ios_simulator)
            Capability.androidMinusSdk -> words(R.string.settings_machines_cap_android_sdk)
            Capability.agentColonClaude -> words(R.string.settings_machines_cap_agent_claude)
            Capability.agentColonCodex -> words(R.string.settings_machines_cap_agent_codex)
            Capability.sandboxColonTrusted -> words(R.string.settings_machines_cap_sandbox_trusted)
            Capability.sandboxColonStandard -> words(R.string.settings_machines_cap_sandbox_standard)
            Capability.sandboxColonAutonomous -> words(R.string.settings_machines_cap_sandbox_autonomous)
            // The generated model keeps no name for a capability it doesn't know.
            Capability.unknown_default_open_api -> words(R.string.android_unknown)
            null -> Words.Plain(id)
        }

    fun capabilities(ids: List<String>): Words = Words.Listing(ids.map(::capability))

    private fun lackReason(reason: String): Words =
        when (reason) {
            "not_verified" -> words(R.string.settings_machines_cap_reason_not_verified)
            "not_installed" -> words(R.string.settings_machines_cap_reason_not_installed)
            "not_logged_in" -> words(R.string.settings_machines_cap_reason_not_logged_in)
            "timeout" -> words(R.string.settings_machines_cap_reason_timeout)
            "probe_failed" -> words(R.string.settings_machines_cap_reason_probe_failed)
            "not_probed" -> words(R.string.settings_machines_cap_reason_not_probed)
            "sdk_not_found" -> words(R.string.settings_machines_cap_reason_sdk_not_found)
            "sdk_incomplete" -> words(R.string.settings_machines_cap_reason_sdk_incomplete)
            "no_backend" -> words(R.string.settings_machines_cap_reason_no_backend)
            "no_egress" -> words(R.string.settings_machines_cap_reason_no_egress)
            "license_not_accepted" -> words(R.string.settings_machines_cap_reason_license_not_accepted)
            "command_line_tools_only" -> words(R.string.settings_machines_cap_reason_command_line_tools_only)
            "no_simulator" -> words(R.string.settings_machines_cap_reason_no_simulator)
            else -> Words.Plain(reason)
        }

    private fun platform(platform: String): Words =
        when (InstancePlatform.decode(platform)) {
            InstancePlatform.linux -> words(R.string.settings_machines_platform_linux)
            InstancePlatform.macos -> words(R.string.settings_machines_platform_macos)
            InstancePlatform.windows -> words(R.string.settings_machines_platform_windows)
            InstancePlatform.unknown_default_open_api -> words(R.string.android_unknown)
            null -> Words.Plain(platform)
        }

    /** Why a machine is out of reach. */
    private fun offline(status: String?): Words =
        words(
            when (status) {
                "unauthorized" -> R.string.settings_machines_status_unauthorized
                "incompatible" -> R.string.settings_machines_status_incompatible
                "identity_mismatch" -> R.string.settings_machines_status_identity_mismatch
                "checking" -> R.string.settings_machines_status_checking
                else -> R.string.settings_machines_status_unreachable
            }
        )

    /** "MacBook (macOS)", and that it clones the project first. */
    fun machine(host: SessionHost, clones: Boolean): Words {
        val name = words(R.string.newtask_runon_machine, host.name, platform(host.platform.value))
        return if (clones) words(R.string.newtask_runon_machine_clone, name) else name
    }

    fun cloneNotice(machine: String, repo: String): Words =
        words(R.string.newtask_runon_clone_notice, machine, project(repo))

    /** What the screen says while a task goes to [machine]. */
    fun sending(machine: String, clones: Boolean, repo: String): Words =
        if (clones) words(R.string.newtask_runon_cloning, project(repo), machine)
        else words(R.string.newtask_runon_starting, machine)

    private fun project(repo: String) = repo.trimEnd('/').substringAfterLast('/')

    fun cloneFailure(code: String?): Words =
        words(
            when (code) {
                "clonerepo_failed_auth" -> R.string.clonerepo_failed_auth
                "clonerepo_failed_exists" -> R.string.clonerepo_failed_exists
                "clonerepo_failed_url" -> R.string.clonerepo_failed_url
                "clonerepo_failed_outside" -> R.string.clonerepo_failed_outside
                "clonerepo_failed_timeout" -> R.string.clonerepo_failed_timeout
                else -> R.string.clonerepo_failed_generic
            }
        )

    // Why a task runs where it runs.

    private val Placement.needs: List<String>
        get() = requirements.map { it.value }

    /** "Needs macOS and Xcode", "Chosen manually", and what is to know about the machine's load. */
    fun reason(placement: Placement): Words {
        val needs = placement.needs
        val preferred = platform(placement.preferred ?: placement.target.platform.value)
        val chosen =
            when (placement.basis) {
                Placement.Basis.load -> words(R.string.placement_basis_load, placement.load?.preferredHost?.name.orEmpty())
                Placement.Basis.manual -> words(R.string.placement_basis_manual)
                Placement.Basis.preference ->
                    if (needs.isEmpty()) words(R.string.placement_basis_preference_none, preferred)
                    else words(R.string.placement_basis_preference, capabilities(needs), preferred)
                Placement.Basis.only_candidate -> words(R.string.placement_basis_only)
                Placement.Basis.requirements -> words(R.string.placement_basis_requirements, capabilities(needs))
                Placement.Basis.unknown_default_open_api ->
                    if (needs.isEmpty()) words(R.string.android_unknown)
                    else words(R.string.placement_basis_requirements, capabilities(needs))
            }
        val load =
            when (placement.load?.state) {
                PlacementLoad.State.busy -> words(R.string.placement_load_busy)
                PlacementLoad.State.unknown -> words(R.string.placement_load_unknown)
                else -> null
            }
        return listOfNotNull(chosen, load).joined(". ")
    }

    /** "Runs on MacBook — Needs Xcode", before the task is started. */
    fun runsOn(placement: Placement): Words {
        val runs = words(R.string.placement_runs_on, placement.target.name, reason(placement))
        val again = placement.load != null && placement.mode == Placement.Mode.auto
        return listOfNotNull(runs, if (again) words(R.string.placement_load_recheck) else null).joined(". ")
    }

    /** "Waits for MacBook — Needs Xcode. …", and where it could run now. */
    fun waits(placement: Placement, wait: PlacementWait): Words {
        val waits = words(R.string.placement_waits_for, placement.target.name, reason(placement))
        val others = wait.alternatives.takeIf { it.isNotEmpty() }
        return listOfNotNull(waits, others?.let { words(R.string.placement_refusal_alternatives, names(it)) }).joined(" ")
    }

    private fun names(hosts: List<SessionHost>) = hosts.joinToString { it.name }

    // Why it would not start.

    /** "Xcode (not installed)". */
    internal fun lacks(capability: String, reason: String?): Words =
        if (reason == null) capability(capability)
        else Words.Joined(listOf(capability(capability), Words.Plain(" ("), lackReason(reason), Words.Plain(")")), "")

    fun refusal(refusal: MachineRefusal): Words {
        val machine = refusal.machine.orEmpty()
        return when (refusal.code) {
            "no_suitable_machine" -> {
                val missing = refusal.missing.map { it.capability }
                val what =
                    when {
                        missing.isEmpty() -> words(R.string.placement_refusal_none_any)
                        refusal.together && missing.size > 1 ->
                            words(R.string.placement_refusal_none_together, capabilities(missing))
                        else -> words(R.string.placement_refusal_none, capabilities(missing))
                    }
                val elsewhere = refusal.elsewhere.takeIf { it.isNotEmpty() }?.joinToString()
                listOfNotNull(what, elsewhere?.let { words(R.string.placement_refusal_elsewhere, it) }).joined(" ")
            }
            "missing_capabilities" -> {
                val missing = refusal.missing.map { lacks(it.capability, it.reason) }.joined(", ")
                // Without a name the server means itself.
                if (refusal.machine == null) words(R.string.placement_refusal_missing_here, missing)
                else words(R.string.placement_refusal_missing, machine, missing)
            }
            "remote_target_unavailable" -> words(R.string.placement_refusal_unavailable, machine)
            "remote_target_unreleased" -> words(R.string.placement_refusal_unreleased, machine)
            "remote_project_missing" -> words(R.string.placement_refusal_project_missing, machine)
            "remote_target_unknown" -> words(R.string.placement_refusal_unknown)
            "remote_project_unknown" -> words(R.string.newtask_runon_project_unknown)
            else -> Words.Plain(refusal.error)
        }
    }

    /** Why a start failed. [sentTo] is the machine it was meant for, if that is known. */
    fun failure(refusal: MachineRefusal, sentTo: String?): Words {
        val machine = refusal.machine ?: sentTo ?: return refusal(refusal)
        return when (refusal.code) {
            "remote_rejected" -> words(R.string.newtask_runon_rejected, machine, refusal.error)
            "remote_upload_failed" -> words(R.string.newtask_runon_upload_failed, machine, refusal.error)
            "remote_clone_failed" -> words(R.string.newtask_runon_clone_failed, machine, cloneFailure(refusal.error))
            "remote_target_unavailable" -> words(R.string.newtask_runon_unavailable, machine)
            "remote_target_unreleased" -> words(R.string.newtask_runon_unreleased, machine)
            "remote_project_missing" -> words(R.string.newtask_runon_project_missing, machine)
            "remote_target_unknown" -> words(R.string.newtask_runon_gone, machine)
            else -> refusal(refusal)
        }
    }

    /** Why a task the server took didn't start right away. */
    fun held(task: HeldTask): Words {
        val machine = task.host?.name
        return when {
            machine != null && task.waiting == true -> words(R.string.toast_task_waiting_for, machine)
            machine != null -> words(R.string.toast_task_held_on, machine)
            else ->
                words(
                    when (task.reason) {
                        HeldReason.usage -> R.string.native_newsession_held
                        HeldReason.memory -> R.string.toast_task_held_memory
                        HeldReason.capacity -> R.string.native_held_reason_capacity
                        else -> R.string.android_newtask_held
                    }
                )
        }
    }

    // What the ⓘ next to them explain.

    val runOnExplanation =
        Explanation(
            words(R.string.tooltip_runon_title),
            words(R.string.tooltip_runon_summary),
            listOf(
                section(R.string.tooltip_runon_auto, R.string.tooltip_runon_auto_body),
                section(R.string.tooltip_runon_code, R.string.tooltip_runon_code_body),
                section(R.string.tooltip_runon_attachments, R.string.tooltip_runon_attachments_body),
                section(R.string.tooltip_runon_failure, R.string.tooltip_runon_failure_body),
            ),
        )

    val derivedExplanation =
        Explanation(
            words(R.string.tooltip_derive_title),
            words(R.string.tooltip_derive_summary),
            listOf(
                section(R.string.tooltip_derive_reads, R.string.tooltip_derive_reads_body),
                section(R.string.tooltip_derive_correct, R.string.tooltip_derive_correct_body),
            ),
        )

    /** Why a task runs there, what it needs and who decided. */
    fun explanation(placement: Placement): Explanation {
        val needs = placement.needs
        val manual = placement.mode == Placement.Mode.manual
        val load = placement.load
        return Explanation(
            words(R.string.tooltip_placement_title, placement.target.name),
            reason(placement),
            listOfNotNull(
                section(
                    R.string.tooltip_placement_needs,
                    if (needs.isEmpty()) words(R.string.tooltip_placement_needs_none) else capabilities(needs),
                ),
                section(
                    R.string.tooltip_placement_how,
                    if (manual) R.string.tooltip_placement_how_manual else R.string.tooltip_placement_how_auto,
                ),
                load?.let { section(R.string.placement_load_observed, observed(placement.target.name, it.selectedReport)) },
                load
                    ?.takeIf { it.state == PlacementLoad.State.diverted }
                    ?.let { section(R.string.placement_load_preferred, observed(it.preferredHost.name, it.preferredReport)) },
                section(R.string.tooltip_placement_by, Words.Plain(placement.by.name)),
            ),
        )
    }

    private fun observed(machine: String, report: HostLoadReport?): Words {
        if (report == null || report.stale) return words(R.string.placement_load_unavailable, machine)
        val perCore = String.format(Locale.getDefault(), "%.2f", report.load1 / report.cpuCount)
        return words(R.string.placement_load_detail, machine, perCore, report.runningSessions)
    }

    /** The machine is out of reach, so the task would wait for it. */
    fun waitExplanation(placement: Placement, wait: PlacementWait): Explanation {
        val machine = placement.target.name
        return Explanation(
            words(R.string.tooltip_waiting_title, machine),
            words(R.string.tooltip_waiting_offline_summary, machine, reason(placement)),
            listOf(
                section(R.string.tooltip_waiting_connection, offline(wait.status)),
                section(R.string.tooltip_waiting_start, R.string.tooltip_waiting_start_body, machine),
                noFallback(wait.alternatives),
            ),
        )
    }

    private fun noFallback(alternatives: List<SessionHost>): Explanation.Section =
        if (alternatives.isEmpty()) section(R.string.tooltip_waiting_fallback, R.string.tooltip_waiting_fallback_none)
        else section(R.string.tooltip_waiting_fallback, R.string.tooltip_waiting_fallback_body, names(alternatives))

    // Tasks that wait for a machine (`DispatchCopy` in `RemoteDispatches.swift`).

    enum class Tone {
        /** Shepherd is working on it. */
        Resolving,
        /** Something has to be fixed on the machine. */
        Blocked,
        /** The machine's to settle. */
        Settling,
    }

    fun shown(task: RemoteDispatch): Boolean =
        task.state in setOf(RemoteDispatchState.unknown, RemoteDispatchState.canceling, RemoteDispatchState.waiting, RemoteDispatchState.held)

    fun cancelable(task: RemoteDispatch): Boolean = shown(task) && task.state != RemoteDispatchState.canceling

    /** The machine couldn't take it even if it were reachable. */
    fun blocked(task: RemoteDispatch): Boolean =
        task.state == RemoteDispatchState.waiting &&
            when (task.readiness?.state) {
                DispatchReadiness.State.missing_capabilities,
                DispatchReadiness.State.project_missing,
                DispatchReadiness.State.unreleased -> true
                else -> false
            }

    fun tone(task: RemoteDispatch): Tone =
        when {
            blocked(task) -> Tone.Blocked
            task.state == RemoteDispatchState.held || task.state == RemoteDispatchState.canceling -> Tone.Settling
            else -> Tone.Resolving
        }

    fun label(task: RemoteDispatch): Words =
        words(
            when {
                blocked(task) -> R.string.remote_dispatch_blocked
                task.state == RemoteDispatchState.canceling -> R.string.remote_dispatch_canceling
                task.state == RemoteDispatchState.held -> R.string.remote_dispatch_held
                task.state == RemoteDispatchState.waiting -> R.string.remote_dispatch_waiting
                else -> R.string.remote_dispatch_unknown
            }
        )

    private fun missing(task: RemoteDispatch): Words =
        task.readiness?.missing.orEmpty().map { lacks(it.capability, it.reason) }.joined(", ")

    /** What the task needs, or what is in its way. */
    fun detail(task: RemoteDispatch): Words? =
        when (task.state) {
            RemoteDispatchState.held -> words(R.string.remote_dispatch_held_detail)
            RemoteDispatchState.waiting ->
                when (task.readiness?.state) {
                    DispatchReadiness.State.missing_capabilities -> words(R.string.remote_dispatch_missing_detail, missing(task))
                    DispatchReadiness.State.project_missing -> words(R.string.remote_dispatch_project_detail)
                    DispatchReadiness.State.unreleased -> words(R.string.remote_dispatch_unreleased_detail)
                    DispatchReadiness.State.ready -> words(R.string.remote_dispatch_ready_detail)
                    else -> task.placement?.let(::reason)
                }
            else -> null
        }

    /** What is said about a task that is settled now, and whether it is bad news. A redirected one shows as a session. */
    fun settled(task: RemoteDispatch): Pair<Words, Boolean>? {
        val machine = task.host.name
        return when (task.state) {
            RemoteDispatchState.started -> words(R.string.toast_dispatch_started_on, machine) to false
            RemoteDispatchState.held -> words(R.string.toast_task_held_on, machine) to false
            RemoteDispatchState.canceled -> words(R.string.toast_dispatch_canceled_on, machine) to false
            RemoteDispatchState.rejected,
            RemoteDispatchState.upload_failed ->
                if (task.code == "remote_clone_failed")
                    words(R.string.toast_dispatch_clone_failed_on, machine, cloneFailure(task.reason)) to true
                else words(R.string.toast_dispatch_declined_on, machine, task.reason ?: task.code.orEmpty()) to true
            else -> null
        }
    }

    fun explanation(task: RemoteDispatch): Explanation {
        val machine = task.host.name
        return when (task.state) {
            RemoteDispatchState.waiting -> waiting(task)
            RemoteDispatchState.held ->
                Explanation(
                    words(R.string.tooltip_held_title, machine),
                    words(R.string.tooltip_held_summary, machine),
                    listOf(
                        section(R.string.tooltip_waiting_start, R.string.tooltip_held_start_body, machine),
                        section(R.string.tooltip_dispatch_cancel, R.string.tooltip_held_cancel_body, machine),
                        section(R.string.tooltip_held_elsewhere, R.string.tooltip_held_elsewhere_body),
                    ),
                )
            RemoteDispatchState.canceling ->
                Explanation(
                    words(R.string.remote_dispatch_canceling),
                    words(R.string.tooltip_dispatch_canceling_summary, machine),
                    listOf(section(R.string.tooltip_dispatch_until, R.string.tooltip_dispatch_until_body, machine)),
                )
            else ->
                Explanation(
                    words(R.string.remote_dispatch_unknown),
                    words(R.string.tooltip_dispatch_unknown_summary, machine),
                    listOf(
                        section(R.string.tooltip_dispatch_check, R.string.tooltip_dispatch_check_body, machine),
                        section(R.string.tooltip_dispatch_once, R.string.tooltip_dispatch_once_body, machine),
                        section(R.string.tooltip_dispatch_cancel, R.string.tooltip_dispatch_cancel_body, machine),
                    ),
                )
        }
    }

    private fun waiting(task: RemoteDispatch): Explanation {
        val machine = task.host.name
        val start = section(R.string.tooltip_waiting_start, R.string.tooltip_waiting_start_body, machine)
        val fallback = noFallback(task.alternatives.orEmpty())
        val cancel = section(R.string.tooltip_dispatch_cancel, R.string.tooltip_waiting_cancel_body, machine)
        if (blocked(task))
            return Explanation(
                words(R.string.tooltip_blocked_title, machine),
                when (task.readiness?.state) {
                    DispatchReadiness.State.missing_capabilities ->
                        words(R.string.tooltip_blocked_missing_summary, machine, missing(task))
                    DispatchReadiness.State.project_missing -> words(R.string.tooltip_blocked_project_summary, machine)
                    else -> words(R.string.tooltip_blocked_unreleased_summary, machine)
                },
                listOf(section(R.string.tooltip_blocked_next, R.string.tooltip_blocked_next_body, machine), fallback, cancel),
            )
        val title = words(R.string.tooltip_waiting_title, machine)
        if (task.readiness?.state == DispatchReadiness.State.ready)
            return Explanation(title, words(R.string.tooltip_waiting_ready_summary, machine), listOf(start, fallback, cancel))
        val reason = task.placement?.let(::reason) ?: words(R.string.android_unknown)
        return Explanation(
            title,
            words(R.string.tooltip_waiting_offline_summary, machine, reason),
            listOf(section(R.string.tooltip_waiting_connection, offline(task.readiness?.status)), start, fallback, cancel),
        )
    }
}
