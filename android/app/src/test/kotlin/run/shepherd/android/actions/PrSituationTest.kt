package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.AutoMergeWait
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.session
import run.shepherd.android.merge.ClaudeHold
import run.shepherd.android.merge.EpicMerge
import run.shepherd.android.server.FeedState

class PrSituationTest {
    private val wait = MergeWaitCode.code_review_pending
    private val status =
        ShepherdJson.decodeFromString<AutoMergeStatus>(
                """{"repoPath":"/r","enabled":true,"state":"idle","sessionId":null,"reason":null,"detail":null,"prNumber":null,"readyCount":0}"""
            )
            .copy(waiting = listOf(AutoMergeWait("s1", wait)))

    private fun hold(id: String, state: PrState = PrState.`open`): ClaudeHold? {
        val pr = openPr().copy(state = state)
        val herd = HerdData(listOf(session("s1"), session("s2")), mapOf("s1" to pr, "s2" to pr), autoMerge = mapOf("/r" to status))
        return assertNotNull(PrSituation.of(FeedState(herd), id, NOW)).hold
    }

    @Test
    fun `an epic only counts as stopped when the server said so`() {
        fun epic(drain: Map<String, DrainStatus>?) =
            PrSituation.of(FeedState(HerdData(listOf(session("s1").copy(baseBranch = "epic/7-x")), drain = drain)), "s1", NOW)?.epic
        fun drain(enabled: Boolean) =
            mapOf(session().repoPath to DrainStatus(session().repoPath, enabled, false, null, null, 0, 0, 1, 7))
        assertEquals(EpicMerge("epic/7-x", stopped = false), epic(null))
        assertEquals(EpicMerge("epic/7-x", stopped = true), epic(emptyMap()))
        assertEquals(EpicMerge("epic/7-x", stopped = true), epic(drain(false)))
        assertEquals(EpicMerge("epic/7-x", stopped = false), epic(drain(true)))
        assertNull(PrSituation.of(FeedState(HerdData(listOf(session("s1")), drain = emptyMap())), "s1", NOW)?.epic)
    }

    @Test
    fun `only the session's own open pull request is held up`() {
        assertEquals(assertNotNull(ClaudeHold.of(openPr(), wait)), hold("s1"))
        assertNull(hold("s2"))
        assertNull(hold("s1", PrState.merged))
    }
}
