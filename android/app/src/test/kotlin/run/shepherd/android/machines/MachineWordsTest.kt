package run.shepherd.android.machines

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject
import run.shepherd.android.R
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.PlacementRefusal
import run.shepherd.android.api.models.PlacementWait
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** `PlacementCopyTests` in `RunOnModelTests.swift` and the state cases of `RemoteDispatchesTests.swift`. */
class MachineWordsTest {
    private val xcodeName = words(R.string.settings_machines_cap_xcode)
    private val xcode = Words.Listing(listOf(xcodeName))
    private val unlicensed =
        Words.Joined(
            listOf(xcodeName, Words.Plain(" ("), words(R.string.settings_machines_cap_reason_license_not_accepted), Words.Plain(")")),
            "",
        )

    private fun Explanation.says(label: Int) = sections.firstOrNull { it.label == words(label) }?.text

    private fun body(json: String) = MachineRefusal.of(ShepherdJson.parseToJsonElement(json) as JsonObject)

    @Test
    fun `load explains a detour and warns without changing the operator's choice`() {
        val report = """{"sampledAt":1,"ageMs":0,"stale":false,"load1":9.6,"cpuCount":8,"runningSessions":4}"""
        fun load(state: String, preferred: String) =
            ""","load":{"state":"$state","preferredHost":$preferred,"preferredReport":$report,"selectedReport":$report}"""
        val diverted = placement("load", extra = load("diverted", LINUX))
        assertEquals(words(R.string.placement_basis_load, "moes-tavern"), MachineWords.reason(diverted))
        assertEquals(
            listOf(words(R.string.placement_runs_on, "MacBook", MachineWords.reason(diverted)), words(R.string.placement_load_recheck)).joined(". "),
            MachineWords.runsOn(diverted),
        )
        val explained = MachineWords.explanation(diverted)
        assertEquals(Words.Plain("4"), (explained.says(R.string.placement_load_observed) as Words.Key).arguments.last())
        assertTrue(explained.says(R.string.placement_load_preferred) != null)
        val manual = placement("manual", mode = "manual", extra = load("busy", MAC))
        assertEquals(
            listOf(words(R.string.placement_basis_manual), words(R.string.placement_load_busy)).joined(". "),
            MachineWords.reason(manual),
        )
        assertEquals(words(R.string.placement_runs_on, "MacBook", MachineWords.reason(manual)), MachineWords.runsOn(manual))
    }

    @Test
    fun `the reason follows what decided`() {
        val needs = """["xcode"]"""
        val linux = words(R.string.settings_machines_platform_linux)
        assertEquals(words(R.string.placement_basis_requirements, xcode), MachineWords.reason(placement("requirements", needs)))
        assertEquals(words(R.string.placement_basis_preference_none, linux), MachineWords.reason(placement("preference", preferred = "\"linux\"")))
        assertEquals(
            words(R.string.placement_basis_preference, xcode, words(R.string.settings_machines_platform_macos)),
            MachineWords.reason(placement("preference", needs, preferred = "\"macos\"")),
        )
        assertEquals(words(R.string.placement_basis_manual), MachineWords.reason(placement("manual", mode = "manual")))
        assertEquals(words(R.string.placement_basis_only), MachineWords.reason(placement("only_candidate")))
        val manual = MachineWords.explanation(placement("manual", mode = "manual"))
        assertEquals(words(R.string.tooltip_placement_title, "MacBook"), manual.title)
        assertEquals(
            listOf(words(R.string.tooltip_placement_needs_none), words(R.string.tooltip_placement_how_manual), Words.Plain("moes-tavern")),
            manual.sections.map { it.text },
        )
    }

    @Test
    fun `a wait names the machines that fit now`() {
        val placement = placement("requirements", """["xcode"]""")
        val wait = PlacementWait("timeout", listOf(linux))
        assertEquals(
            listOf(
                    words(R.string.placement_waits_for, "MacBook", MachineWords.reason(placement)),
                    words(R.string.placement_refusal_alternatives, "moes-tavern"),
                )
                .joined(" "),
            MachineWords.waits(placement, wait),
        )
        val explained = MachineWords.waitExplanation(placement, wait)
        assertEquals(words(R.string.settings_machines_status_unreachable), explained.says(R.string.tooltip_waiting_connection))
        assertEquals(words(R.string.tooltip_waiting_fallback_body, "moes-tavern"), explained.sections.last().text)
        val revoked = MachineWords.waitExplanation(placement, wait.copy(status = "unauthorized", alternatives = emptyList()))
        assertEquals(words(R.string.settings_machines_status_unauthorized), revoked.says(R.string.tooltip_waiting_connection))
        assertEquals(words(R.string.tooltip_waiting_fallback_none), revoked.sections.last().text)
    }

    @Test
    fun `a refusal says what is missing or out of reach`() {
        val none = body("""{"error":"no","code":"no_suitable_machine","together":true,"missing":["xcode","sdk:ios"],"elsewhere":[$MAC]}""")!!
        val both = Words.Listing(listOf(xcodeName, words(R.string.settings_machines_cap_sdk_ios)))
        assertEquals(
            listOf(words(R.string.placement_refusal_none_together, both), words(R.string.placement_refusal_elsewhere, "MacBook")).joined(" "),
            MachineWords.refusal(none),
        )
        assertEquals(words(R.string.placement_refusal_none, xcode), MachineWords.refusal(none.copy(missing = none.missing.take(1), elsewhere = emptyList())))
        assertEquals(words(R.string.placement_refusal_none_any), MachineWords.refusal(MachineRefusal("no_suitable_machine")))
        val lacking =
            body("""{"error":"no","code":"missing_capabilities","host":$MAC,"missing":[{"capability":"xcode","reason":"license_not_accepted"}]}""")!!
        assertEquals(words(R.string.placement_refusal_missing, "MacBook", unlicensed), MachineWords.refusal(lacking))
        assertEquals(MachineWords.refusal(lacking), MachineWords.failure(lacking, null))
        assertEquals(words(R.string.placement_refusal_missing_here, unlicensed), MachineWords.refusal(lacking.copy(machine = null)))
        assertEquals(words(R.string.newtask_runon_rejected, "MacBook", "busy"), MachineWords.failure(MachineRefusal("remote_rejected", "busy", "MacBook"), null))
        assertEquals(words(R.string.newtask_runon_unavailable, "MacBook"), MachineWords.failure(MachineRefusal("remote_target_unavailable"), "MacBook"))
        assertEquals(
            words(R.string.newtask_runon_clone_failed, "MacBook", words(R.string.clonerepo_failed_auth)),
            MachineWords.failure(MachineRefusal("remote_clone_failed", "clonerepo_failed_auth", "MacBook"), null),
        )
        assertEquals(words(R.string.clonerepo_failed_generic), MachineWords.cloneFailure("first_run_pending"))
    }

    @Test
    fun `a preview's refusal names the same as an error`() {
        for (missing in listOf("""["xcode"]""", """[{"capability":"xcode","reason":"not_installed"}]""")) {
            val json = """{"code":"missing_capabilities","error":"no","host":$MAC,"missing":$missing}"""
            val preview = MachineRefusal(ShepherdJson.decodeFromString<PlacementRefusal>(json))
            assertEquals(body(json), preview)
            assertEquals("xcode", preview.missing.single().capability)
        }
    }

    @Test
    fun `what can't be read of a refusal doesn't hide the rest`() {
        val odd = body("""{"error":"no","code":"no_suitable_machine","host":7,"together":"x","elsewhere":{},"missing":[3.5,null,["a"],"xcode"]}""")!!
        assertEquals("xcode", odd.missing.last().capability)
        assertNull(odd.machine)
        assertNull(body("""{"error":"no","code":"usage_hold"}"""))
        assertNull(body("""{"error":"no"}"""))
    }

    @Test
    fun `an unknown name reads as itself`() {
        assertEquals(xcodeName, MachineWords.capability("xcode"))
        assertEquals(Words.Plain("quantum"), MachineWords.capability("quantum"))
        assertEquals(12, MachineWords.requirementOptions.size)
        val name = words(R.string.newtask_runon_machine, "MacBook", words(R.string.settings_machines_platform_macos))
        assertEquals(name, MachineWords.machine(mac, clones = false))
        assertEquals(words(R.string.newtask_runon_machine_clone, name), MachineWords.machine(mac, clones = true))
        assertEquals(words(R.string.newtask_runon_cloning, "murmur", "MacBook"), MachineWords.sending("MacBook", true, "/home/me/murmur"))
        assertEquals(words(R.string.newtask_runon_starting, "MacBook"), MachineWords.sending("MacBook", false, "/home/me/murmur"))
        assertEquals(words(R.string.newtask_runon_clone_notice, "MacBook", "murmur"), MachineWords.cloneNotice("MacBook", "/home/me/murmur"))
    }

    @Test
    fun `a held task says where it waits`() {
        val waiting = HeldTask(held = true, id = "d1", count = 1, host = mac, waiting = true)
        assertEquals(words(R.string.toast_task_waiting_for, "MacBook"), MachineWords.held(waiting))
        assertEquals(words(R.string.toast_task_held_on, "MacBook"), MachineWords.held(waiting.copy(waiting = null)))
        assertEquals(words(R.string.android_newtask_held), MachineWords.held(waiting.copy(host = null)))
    }

    @Test
    fun `the states of a waiting task are told apart`() {
        val waiting = dispatch()
        assertEquals(words(R.string.remote_dispatch_waiting), MachineWords.label(waiting))
        assertEquals(words(R.string.placement_basis_requirements, xcode), MachineWords.detail(waiting))
        assertEquals(MachineWords.Tone.Resolving, MachineWords.tone(waiting))
        assertTrue(MachineWords.cancelable(waiting))

        val blocked =
            dispatch(readiness = """{"state":"missing_capabilities","missing":[{"capability":"xcode","reason":"license_not_accepted"}]}""")
        assertEquals(words(R.string.remote_dispatch_blocked), MachineWords.label(blocked))
        assertEquals(words(R.string.remote_dispatch_missing_detail, unlicensed), MachineWords.detail(blocked))
        assertEquals(MachineWords.Tone.Blocked, MachineWords.tone(blocked))

        val held = dispatch(state = "held", readiness = null)
        assertEquals(words(R.string.remote_dispatch_held) to words(R.string.remote_dispatch_held_detail), MachineWords.label(held) to MachineWords.detail(held))
        assertEquals(MachineWords.Tone.Settling, MachineWords.tone(held))
        assertEquals(words(R.string.tooltip_held_title, "MacBook"), MachineWords.explanation(held).title)

        val unknown = dispatch(state = "unknown", readiness = null)
        assertEquals(words(R.string.remote_dispatch_unknown) to null, MachineWords.label(unknown) to MachineWords.detail(unknown))
        assertTrue(MachineWords.cancelable(unknown))
        val canceling = dispatch(state = "canceling", readiness = null)
        assertEquals(words(R.string.remote_dispatch_canceling), MachineWords.label(canceling))
        assertTrue(MachineWords.shown(canceling))
        assertFalse(MachineWords.cancelable(canceling))
        assertFalse(MachineWords.shown(dispatch(state = "started")))
        assertFalse(MachineWords.shown(dispatch(state = "from_the_future")))
    }

    @Test
    fun `the explanation says when it starts and that nothing falls back`() {
        val offline = MachineWords.explanation(dispatch())
        assertEquals(words(R.string.tooltip_waiting_title, "MacBook"), offline.title)
        assertEquals(words(R.string.settings_machines_status_unreachable), offline.says(R.string.tooltip_waiting_connection))
        assertEquals(words(R.string.tooltip_waiting_fallback_body, "moes-tavern"), offline.says(R.string.tooltip_waiting_fallback))
        val alone = MachineWords.explanation(dispatch(alternatives = "[]"))
        assertEquals(words(R.string.tooltip_waiting_fallback_none), alone.says(R.string.tooltip_waiting_fallback))
        val ready = MachineWords.explanation(dispatch(readiness = """{"state":"ready"}"""))
        assertEquals(words(R.string.tooltip_waiting_ready_summary, "MacBook"), ready.summary)
        assertNull(ready.says(R.string.tooltip_waiting_connection))
        val blocked = MachineWords.explanation(dispatch(readiness = """{"state":"project_missing"}"""))
        assertEquals(words(R.string.tooltip_blocked_project_summary, "MacBook"), blocked.summary)
    }
}
