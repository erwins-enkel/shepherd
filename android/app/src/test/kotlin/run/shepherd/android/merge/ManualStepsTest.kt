package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import run.shepherd.android.api.models.MergeStep
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.session

class ManualStepsTest {
    private fun due(steps: String, acked: Long? = null) =
        ManualSteps.due(
            session().copy(manualSteps = ShepherdJson.decodeFromString(steps), manualStepsAckedAt = acked)
        )

    @Test
    fun `steps are due before the merge unless they say otherwise`() {
        val steps = """[{"id":"a","text":"Set the secret","postMerge":false},{"id":"b","text":"Deploy","postMerge":true}]"""
        assertEquals(listOf<String?>("Set the secret"), due(steps))
        assertEquals(emptyList(), due(steps, acked = 1))
        assertEquals(emptyList(), due("[]"))
    }

    @Test
    fun `a step that can't be read is due as well`() {
        assertEquals(listOf(null, null, "x"), due("""[{"id":"a"},{"text":{},"postMerge":"?"},{"text":"x","postMerge":null}]"""))
    }

    @Test
    fun `steps are owed until the record is cleared`() {
        val record =
            PostMergeSteps("s1", "T", "/a", 7, "Ship", listOf(MergeStep("a", "x", true, null)), null, null, 1, 1, null)
        assertNotNull(ManualSteps.owed(record))
        assertNull(ManualSteps.owed(record.copy(clearedAt = 1)))
        assertNull(ManualSteps.owed(null))
    }
}
