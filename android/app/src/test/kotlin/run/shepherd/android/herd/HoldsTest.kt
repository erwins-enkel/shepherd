package run.shepherd.android.herd

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import run.shepherd.android.R
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.api.models.HoldParams
import run.shepherd.android.api.models.HoldReason
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.merge.ProgressStrip

/** The tables are the web app's, so they are compared with its source. */
class HoldsTest {
    private val lib = File(assertNotNull(System.getProperty("shepherd.ui.lib")))

    private fun between(file: String, start: String, end: String) =
        lib.resolve(file).readText().substringAfter(start, "").substringBefore(end).also { assert(it.isNotEmpty()) { "$file has no $start" } }

    private val known = HoldCode.entries - HoldCode.unknown_default_open_api

    @Test
    fun `every hold is classified as in the web app`() {
        val table = between("hold.ts", "const HOLD_AWAITS_OPERATOR: Record<HoldCode, boolean> = {", "\n};")
        val classes = Regex("""^\s*"?([a-z-]+)"?: (true|false),""", RegexOption.MULTILINE).findAll(table).associate { it.groupValues[1] to it.groupValues[2].toBoolean() }
        assertEquals(known.associate { it.value to (it in Holds.awaiting) }, classes)
        val requests = between("hold.ts", "export function holdIsOperatorRequest", "\n}")
        assertEquals(Holds.requests.map { it.value }.toSet(), Regex("""hold\.code === "([a-z-]+)"""").findAll(requests).map { it.groupValues[1] }.toSet())
    }

    @Test
    fun `what the merge waits for is the operator's as in the web app`() {
        val codes = Regex(""""([a-z_]+)"""").findAll(between("auto-merge-banner.ts", "const OPERATOR_CODES", "]);")).map { it.groupValues[1] }.toSet()
        assertEquals(codes, ProgressStrip.operators.map { it.value }.toSet())
    }

    @Test
    fun `a hold that waits for the operator has words, and only such a one`() {
        for (code in known) assertEquals(code in Holds.awaiting, Holds.line(HoldReason(code)) != null, code.value)
        assertNull(Holds.line(HoldReason(HoldCode.unknown_default_open_api)))
    }

    @Test
    fun `the words name what the hold does`() {
        fun line(code: HoldCode, params: HoldParams) = Holds.line(HoldReason(code, params))
        assertEquals(Words.Plain("Which one?"), line(HoldCode.autopilotMinusPaused, HoldParams(question = " Which one? ")))
        assertEquals(words(R.string.hold_plan_rework, 2L, 3L), line(HoldCode.planMinusRework, HoldParams(round = 2, cap = 3)))
        assertEquals(
            words(R.string.hold_automerge_held, words(R.string.automergebanner_signoff)),
            line(HoldCode.automergeMinusHeld, HoldParams(waitCode = MergeWaitCode.signoff)),
        )
        assertEquals(words(R.string.hold_automerge_held_generic), line(HoldCode.automergeMinusHeld, HoldParams(waitCode = MergeWaitCode.unknown_default_open_api)))
        assertEquals(words(R.string.hold_login_request, "example.com"), line(HoldCode.loginMinusRequest, HoldParams(host = "example.com")))
        assertEquals(words(R.string.hold_gh_permission_request, "packages"), line(HoldCode.ghMinusPermissionMinusRequest, HoldParams(permission = "packages")))
    }
}
