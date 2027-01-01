package run.shepherd.android.plan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.FileTreeChange
import run.shepherd.android.api.models.FileTreeEntry
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

class PlanRulesTest {
    /** `VisualBlocksCoreTests.swift` */
    @Test
    fun `the tree groups paths that come interleaved`() {
        val paths = listOf("src/a.swift", "README.md", "/src/nested/b.swift", "src/c.swift", "///")
        val rows = FileTree.rows(paths.map { FileTreeEntry(it, FileTreeChange.added) })
        assertEquals(listOf("src", "a.swift", "nested", "b.swift", "c.swift", "README.md"), rows.map { it.name })
        assertEquals(listOf(0, 1, 1, 2, 1, 0), rows.map { it.depth })
        assertEquals(listOf(true, false, true, false, false, false), rows.map { it.entry == null })
        assertEquals("src/nested/b.swift", rows[3].path)
    }

    @Test
    fun `a very deep path is no problem`() {
        val rows = FileTree.rows(listOf(FileTreeEntry("d/".repeat(5_000) + "f", FileTreeChange.added)))
        assertEquals(5_001, rows.size)
    }

    @Test
    fun `every known block is read, unknown ones are left out`() {
        val blocks =
            json(
                """[
                {"type":"rich-text","id":"1","markdown":"## Architecture"},
                {"type":"callout","id":"2","tone":"later","markdown":"Reuse."},
                {"type":"file-tree","id":"3","entries":[{"path":"a/B.kt","change":"added","note":"n"}]},
                {"type":"diff","id":"4","path":"B.kt","summary":"Add","annotations":[{"label":"l","note":"n"}]},
                {"type":"code","id":"5","filename":"B.kt","code":"val a = 1"},
                {"type":"annotated-code","id":"6","filename":"B.kt","annotations":[{"note":"n"}]},
                {"type":"table","id":"7","columns":["State"],"rows":[["Approved","extra"]]},
                {"type":"checklist","id":"8","items":[{"id":"v","label":"TalkBack","checked":true}]},
                {"type":"mermaid","id":"9","source":"flowchart LR"},
                {"type":"wireframe","id":"10","surface":"watch","html":"<script>x</script>"},
                {"type":"api-endpoint","id":"11","method":"POST","path":"/x","responses":[{"status":200}]},
                {"type":"data-model","id":"12","entities":[{"id":"g","name":"G","fields":[{"name":"a","type":"b"}]}]},
                {"type":"future-block","id":"13","markdown":"must stay inert"}
                ]"""
            )
        val read = PlanBlock.of(blocks as kotlinx.serialization.json.JsonArray)
        assertEquals(12, read.size)
        assertEquals(12, read.map { it::class }.toSet().size)
        assertFalse(PlanBlock.Broken in read)
    }

    @Test
    fun `a malformed known block shows as missing and takes nothing else with it`() {
        val blocks =
            listOf(
                json("""{"type":"table","id":"t","columns":"no"}"""),
                json("""{"type":"callout","id":"c","tone":{},"markdown":""}"""),
                json("""{"id":"no type"}"""),
                null,
                json("""{"type":"rich-text","id":"1","markdown":"ok"}"""),
            )
        val read = PlanBlock.of(blocks)
        assertEquals(List(4) { PlanBlock.Broken }, read.take(4))
        assertIs<PlanBlock.RichText>(read[4])
        assertEquals(emptyList(), PlanBlock.of(null))
    }

    @Test
    fun `an effort switch withholds go only where go was possible`() {
        val session = planning().copy(effort = "high", executionEffort = "low")
        val low = words(R.string.effort_label_low)
        val withheld = EffortSwitch(words(R.string.effort_switch_withheld_unconfirmed, low), true)
        assertNull(EffortSwitch.of(session, gate(), null))
        assertEquals(withheld, EffortSwitch.of(session, gate(), "unconfirmed"))
        val failed = gate().copy(effortSwitchError = PlanGate.EffortSwitchError.unconfirmed)
        assertEquals(withheld, EffortSwitch.of(session, failed, "busy"), "the gate's own code wins")
        assertNull(EffortSwitch.of(session, failed.copy(approved = false), null), "nothing to release any more")
        val kept = gate().copy(approved = false, effortSwitchError = PlanGate.EffortSwitchError.restore_skipped)
        fun kept(effort: Words) = EffortSwitch(words(R.string.effort_switch_not_restored, effort), false)
        assertEquals(kept(low), EffortSwitch.of(session.copy(activeEffort = "low"), kept, null))
        assertEquals(kept(words(R.string.effort_label_high)), EffortSwitch.of(session, kept, null))
        val newer = gate().copy(effortSwitchError = PlanGate.EffortSwitchError.unknown_default_open_api)
        assertNull(EffortSwitch.of(session, newer, null))
    }

    @Test
    fun `the running reviewer counts only with its program`() {
        val gate = gate().copy(reviewerProvider = AgentProvider.claude, reviewerModel = "saved", reviewerEffort = "high")
        fun names(reviewer: Reviewer?) = PlanEnvironment.reviewer(reviewer, gate)
        assertTrue(Words.Plain("live") in names(Reviewer(AgentProvider.codex, "live", "low")))
        assertTrue(Words.Plain("saved") in names(Reviewer(null, "orphan", null)))
        assertTrue(Words.Plain("saved") in names(null))
        assertEquals(listOf(words(R.string.planpanel_env_unavailable)), PlanEnvironment.reviewer(null, null))
    }
}
