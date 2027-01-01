package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixOption
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.epics.EpicHold.Action
import run.shepherd.android.epics.EpicHold.Scope
import run.shepherd.android.epics.EpicHold.Tone
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.server.BaseHold

val heldByCodex: EpicAutoBlockers =
    ShepherdJson.decodeFromString<EpicAutoBlockers>(
        """
        {"agentProvider":"codex","preselect":"autonomous_claude",
         "causes":[{"code":"sandbox_interactive","scope":"repo","detail":"standard"},
          {"code":"sandbox_provider_unconfined","scope":"epic","detail":"codex"},
          {"code":"sandbox_backend_unavailable","scope":"host","detail":"autonomous"},
          {"code":"sandbox_future","scope":"planet","detail":"x"}],
         "options":[{"id":"autonomous_claude","changes":{"sandboxProfile":"autonomous","agentProvider":"claude"},"enabled":true,
           "checks":[{"id":"cli","ok":true},{"id":"bwrap","ok":true},{"id":"egress","ok":true}]},
          {"id":"trusted","changes":{"sandboxProfile":"trusted"},"enabled":true,"checks":[]},
          {"id":"autonomous","changes":{"sandboxProfile":"autonomous"},"enabled":false,"why":"cli","checks":[{"id":"cli","ok":false}]}]}
        """
    )

class EpicHoldTest {
    private data class Case(val reason: String, val detail: String, val scope: Scope, val tone: Tone, val actions: List<Action>)

    @Test
    fun `every hold names its reason and exactly the way out there is`() {
        val session = { id: String -> listOf(Action.OpenSession(id)) }
        val cases =
            listOf(
                Case("bootstrap_incomplete", "ci_on_main,P2", Scope.Repo, Tone.Halt, listOf(Action.OverrideBootstrap)),
                Case("usage", "", Scope.Run, Tone.Halt, listOf(Action.LiftUsage)),
                Case(
                    "epic_base_conflict",
                    "epic/193",
                    Scope.Epic,
                    Tone.Halt,
                    listOf(Action.ResolveBase, Action.ContinueBase(BaseHold.Base)),
                ),
                Case("epic_base_stale", "epic/193", Scope.Epic, Tone.Halt, listOf(Action.ContinueBase(BaseHold.Base))),
                Case("epic_predecessor_unlanded", "#180", Scope.Epic, Tone.Halt, listOf(Action.ContinueBase(BaseHold.Predecessor))),
                Case("blocked", "TASK-07", Scope.Epic, Tone.Halt, session("s-7")),
                Case("changes_requested", "TASK-07", Scope.Epic, Tone.Halt, session("s-7")),
                Case("error", "TASK-08", Scope.Epic, Tone.Halt, session("s-8")),
                Case("awaiting_approval", "189", Scope.Epic, Tone.Wait, listOf(Action.Approve)),
                Case("epic_claim_orphaned", "188", Scope.Epic, Tone.Halt, listOf(Action.ReleaseClaim(188))),
            )
        for (case in cases) {
            val hold = assertNotNull(EpicHold.of(drain(case.reason, case.detail), 193), case.reason)
            assertEquals(case, Case(hold.code, case.detail, hold.scope, hold.tone, hold.actions))
        }
        assertEquals(cases.size, cases.map { EpicHold.of(drain(it.reason, it.detail), 193)?.detail }.toSet().size, "no two read the same")
        val missing = listOf(words(R.string.readiness_gf_ci_on_main_title), Words.Plain("P2")).joined(", ")
        assertEquals(
            words(R.string.epic_rowhold_bootstrap_text, missing),
            EpicHold.of(drain("bootstrap_incomplete", "ci_on_main,P2"), 193)?.text,
        )
    }

    @Test
    fun `nothing is offered that can't be done here`() {
        assertEquals(emptyList(), EpicHold.of(drain("blocked", "TASK-99"), 193)?.actions, "no such session")
        assertEquals(emptyList(), EpicHold.of(drain("blocked", "TASK-09"), 193)?.actions, "on another machine")
        assertEquals(emptyList(), EpicHold.of(drain("epic_claim_orphaned", "x"), 193)?.actions)
    }

    @Test
    fun `a hold belongs to its own epic`() {
        assertNull(EpicHold.of(drain("usage"), 194))
        assertNull(EpicHold.of(drain(null), 193))
        assertNull(EpicHold.of(null, 193))
    }

    @Test
    fun `a reason without an action here is told in words`() {
        fun text(reason: String, detail: String? = null) = EpicHold.of(drain(reason, detail), 193)?.text
        assertEquals(words(R.string.epic_hold_epic_unreadable), text("epic_unreadable"))
        assertEquals(words(R.string.epic_hold_epic_base_unavailable, "epic/193-x"), text("epic_base_unavailable", "epic/193-x"))
        assertEquals(words(R.string.epic_hold_target_repo_drain_off, "o/target"), text("target_repo_drain_off", "o/target"))
        assertEquals(words(R.string.drain_paused_credits), text("credits"))
        assertEquals(words(R.string.drain_paused_memory), text("memory_pressure"))
    }

    @Test
    fun `a hold counts although the server doesn't call the run paused`() {
        fun hold(reason: String, detail: String) = assertNotNull(EpicHold.of(drain(reason, detail, paused = false), 193), reason)
        val needs = listOf(words(R.string.settings_machines_cap_xcode), Words.Plain("new:thing")).joined(", ")
        val texts =
            mapOf(
                hold("machine_offline", "Studio") to words(R.string.epic_hold_machine_offline, "Studio"),
                hold("machine_unfit", "Studio") to words(R.string.epic_hold_machine_unfit, "Studio"),
                hold("machine_stacked", "Studio") to words(R.string.epic_hold_machine_stacked, "Studio"),
                hold("no_suitable_machine", "xcode, new:thing") to words(R.string.epic_hold_no_suitable_machine, needs),
                hold("awaiting_signoff", "TASK-99") to words(R.string.epic_hold_awaiting_signoff, "TASK-99"),
            )
        for ((hold, text) in texts) {
            assertEquals(text, hold.text)
            assertEquals(text, hold.detail)
            assertEquals(EpicHold.Tone.Halt, hold.tone)
        }
        assertEquals(listOf(EpicHold.Action.OpenSession("s-7")), hold("awaiting_signoff", "TASK-07").actions)
    }

    @Test
    fun `an unknown reason is explained while it stops the run, without an action`() {
        val unknown = assertNotNull(EpicHold.of(drain("new_reason"), 193))
        assertEquals(words(R.string.native_ios_epic_hold_unknown_text, "new_reason"), unknown.text)
        assertEquals(emptyList(), unknown.actions)
        for (quiet in listOf("cap", "empty")) assertNull(EpicHold.of(drain(quiet, paused = false), 193))
    }

    @Test
    fun `a sandbox reason is a halt of its own`() {
        for (reason in EpicHalt.reasons) {
            assertEquals(EpicHalt(reason, "codex"), EpicHalt.of(drain(reason, "codex"), 193))
            assertNull(EpicHold.of(drain(reason, "codex"), 193), reason)
        }
        assertNull(EpicHalt.of(drain("sandbox_interactive"), 194))
        assertNull(EpicHalt.of(drain("epic_claim_orphaned"), 193))
        assertNull(EpicHalt.of(null, 193))
    }

    @Test
    fun `the list names what halts an epic until nothing is left of it`() {
        val halt = EpicHalt("sandbox_provider_unconfined", "codex")
        val codex = words(R.string.epic_autofix_short_provider, words(R.string.agent_provider_codex))
        assertEquals(codex, EpicAutoFix.short(halt, null))
        assertEquals(
            listOf(
                    words(R.string.epic_autofix_short_interactive),
                    codex,
                    words(R.string.epic_autofix_short_backend),
                    words(R.string.epic_autofix_short_other),
                )
                .joined(" "),
            EpicAutoFix.short(halt, heldByCodex),
        )
        assertNull(EpicAutoFix.short(halt, noBlockers))
        assertNull(EpicAutoFix.short(null, heldByCodex))
    }

    @Test
    fun `causes and ways out say what they are about`() {
        val causes = heldByCodex.causes.map(EpicAutoFix::cause)
        assertEquals(
            listOf(
                words(R.string.epic_autofix_scope_repo),
                words(R.string.epic_autofix_scope_epic),
                words(R.string.epic_autofix_scope_host),
                Words.Plain("?"),
            ),
            causes.map { it.scope },
        )
        assertEquals(listOf(null, null, words(R.string.tooltip_autofix_scope_host_body), null), causes.map { it.help })
        assertEquals(words(R.string.epic_autofix_cause_other), causes.last().text)

        val (claude, trusted, autonomous) = heldByCodex.options.map { EpicAutoFix.option(it, heldByCodex, "calendar") }
        val claudeCli = words(R.string.agent_provider_claude)
        val codexCli = words(R.string.agent_provider_codex)
        val sandbox = words(R.string.epic_autofix_title_sandbox, words(R.string.epic_autofix_profile_autonomous))
        assertEquals(listOf(sandbox, words(R.string.epic_autofix_cli, claudeCli)).joined(" + "), claude.title)
        assertEquals(words(R.string.epic_autofix_where_both), claude.place)
        assertEquals(
            listOf(words(R.string.epic_autofix_changes_label), words(R.string.epic_autofix_change_cli, codexCli, claudeCli)).joined(" "),
            claude.change,
        )
        assertEquals(
            listOf(words(R.string.epic_autofix_check_bwrap_ok), words(R.string.epic_autofix_check_egress_ok)),
            claude.checks.map { it.text },
        )
        assertEquals(words(R.string.epic_autofix_risk_trusted, "calendar"), trusted.risk)
        assertEquals(words(R.string.epic_autofix_body_keeps_cli, codexCli), trusted.body)
        assertEquals(words(R.string.epic_autofix_title_autonomous_only), autonomous.title)
        assertEquals(words(R.string.epic_autofix_disabled_cli, codexCli), autonomous.disabledWhy)
        assertTrue(!autonomous.enabled && autonomous.checks.isEmpty())
        assertEquals(
            listOf(
                    words(R.string.epic_autofix_done_sandbox, "calendar", words(R.string.epic_autofix_profile_autonomous)),
                    words(R.string.epic_autofix_done_cli, claudeCli),
                )
                .joined(" "),
            EpicAutoFix.effect(heldByCodex.options.first().changes, "calendar"),
        )
    }

    @Test
    fun `only a way that is enabled and understood can be chosen`() {
        fun selected(picked: EpicAutoFixOption.Id?, all: EpicAutoBlockers = heldByCodex) = EpicAutoFix.selected(all, picked)?.id
        assertEquals(EpicAutoFixOption.Id.autonomous_claude, selected(null))
        assertEquals(EpicAutoFixOption.Id.trusted, selected(EpicAutoFixOption.Id.trusted))
        assertEquals(EpicAutoFixOption.Id.autonomous_claude, selected(EpicAutoFixOption.Id.autonomous))
        val odd =
            ShepherdJson.decodeFromString<EpicAutoBlockers>(
                """{"agentProvider":"codex","causes":[],"preselect":"trusted",
                "options":[{"id":"trusted","changes":{"sandboxProfile":"vault"},"enabled":true,"checks":[]}]}"""
            )
        assertNull(selected(null, odd))
        assertNull(selected(null, noBlockers))
    }
}
