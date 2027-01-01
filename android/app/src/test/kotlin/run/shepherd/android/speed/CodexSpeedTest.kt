package run.shepherd.android.speed

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedLaunch
import run.shepherd.android.api.models.CodexSpeedObservation
import run.shepherd.android.api.models.CodexSpeedOptions
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.REPLY_LIMIT
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SpeedApi
import run.shepherd.android.server.Written
import run.shepherd.android.server.sendingOnce

/** The cases of `CodexSpeedTests.swift`, the default for new tasks, and a server that only lets this phone look. */
@OptIn(ExperimentalCoroutinesApi::class)
class CodexSpeedTest {
    private class Fake(var choices: SpeedChoices? = SpeedChoices.Open(CodexSpeedOptions(null))) : SpeedServer {
        var answer: suspend (CodexSpeed) -> Written<CodexSpeed> = { Written.Done(it) }
        var writes = 0

        override suspend fun options(id: String?) = choices ?: throw ServerProblemException(ServerProblem.Unreachable)

        override suspend fun save(id: String?, speed: CodexSpeed): Written<CodexSpeed> {
            writes++
            return answer(speed)
        }
    }

    private fun control(server: Fake) = CodexSpeedControl("s1", CodexSpeed.codex, server)

    @Test
    fun `reasons, observed speeds and choices have their words`() {
        val reasons =
            mapOf(
                "version" to R.string.codex_speed_unavailable_version,
                "login" to R.string.codex_speed_unavailable_login,
                "disabled" to R.string.codex_speed_unavailable_policy,
                "sandboxed" to R.string.codex_speed_sandboxed,
                "model" to R.string.codex_speed_unavailable_model,
                "future" to R.string.codex_speed_unavailable_unknown,
                null to R.string.codex_speed_unavailable_unknown,
            )
        for ((reason, text) in reasons) assertEquals(words(text), CodexSpeedRules.reason(reason))
        val tiers =
            mapOf(
                "priority" to R.string.codex_speed_fast,
                "fast" to R.string.codex_speed_fast,
                "default" to R.string.codex_speed_standard,
                "ultrafast" to R.string.codex_speed_ultrafast,
                "" to R.string.codex_speed_unknown,
                null to R.string.codex_speed_unknown,
            )
        for ((tier, text) in tiers) assertEquals(words(text), CodexSpeedRules.observed(tier))
        assertEquals(Words.Plain("future"), CodexSpeedRules.observed("future"))
        assertEquals(words(R.string.codex_speed_fast), CodexSpeedRules.choice(CodexSpeed.fast))
        assertEquals(words(R.string.codex_speed_standard), CodexSpeedRules.choice(CodexSpeed.standard))
        assertEquals(words(R.string.codex_speed_inherit), CodexSpeedRules.choice(null))
    }

    @Test
    fun `an observation counts only for the newest process`() {
        val launch = CodexSpeedLaunch(CodexSpeed.fast, null, 10.0)
        val old = CodexSpeedObservation("default", 9.0)
        val current = CodexSpeedObservation("priority", 10.0)
        val newest = CodexSpeedObservation("ultrafast", 11.0)
        assertNull(CodexSpeedRules.observation(null, current, newest))
        assertNull(CodexSpeedRules.observation(launch, old))
        assertEquals(current, CodexSpeedRules.observation(launch, current))
        assertEquals(newest, CodexSpeedRules.observation(launch, current, newest))
        assertEquals(newest, CodexSpeedRules.observation(launch, newest, current))
        assertNull(CodexSpeedRules.observation(launch, current, CodexSpeedObservation(null, 10.0))?.tier)
    }

    @Test
    fun `a refusal, a wait and a fallback are told apart`() {
        val open = session().copy(codexSpeed = CodexSpeed.standard)
        val ended = open.copy(status = SessionStatus.archived)
        fun notes(session: Session, value: CodexSpeed, options: CodexSpeedOptions? = null) =
            CodexSpeedRules.notes(session, value, options)
        assertEquals(listOf(words(R.string.codex_speed_pending)), notes(open, CodexSpeed.standard))
        assertEquals(listOf(words(R.string.codex_speed_pending_archived)), notes(ended, CodexSpeed.standard))
        val refused = listOf(words(R.string.codex_speed_standard_refused))
        assertEquals(refused, notes(ended.copy(codexStandardBlocked = true), CodexSpeed.standard))
        assertEquals(refused, notes(ended, CodexSpeed.standard, CodexSpeedOptions(null, standardAvailable = false)))
        assertEquals(emptyList(), notes(ended, CodexSpeed.standard, CodexSpeedOptions("sandboxed")))
        val fellBack = ended.copy(codexSpeedLaunch = CodexSpeedLaunch(CodexSpeed.codex, "model", 10.0))
        assertEquals(
            listOf(words(R.string.codex_speed_pending_archived), words(R.string.codex_speed_fallback, CodexSpeedRules.reason("model"))),
            notes(fellBack, CodexSpeed.fast),
        )
        assertEquals(emptyList(), notes(fellBack, CodexSpeed.codex))
    }

    @Test
    fun `a failed save keeps the saved speed and says why`() = runTest {
        val server = Fake()
        val control = control(server)
        assertEquals(listOf(true, false, false), listOf(CodexSpeed.codex, CodexSpeed.standard, CodexSpeed.fast).map(control::isEnabled))
        control.load()
        assertTrue(control.isEnabled(CodexSpeed.fast) && control.isEnabled(CodexSpeed.standard))
        control.select(CodexSpeed.fast)
        assertEquals(CodexSpeed.fast, control.value)
        assertNull(control.failure)
        val failures =
            mapOf(
                Written.Refused("model", "server wording") to CodexSpeedRules.reason("model"),
                Written.Offline to words(R.string.codex_speed_save_failed),
                Written.Lost to words(R.string.android_plan_unconfirmed),
            )
        for ((answer, text) in failures) {
            server.answer = { answer }
            control.select(CodexSpeed.standard)
            assertEquals(CodexSpeed.fast to text, control.value to control.failure)
        }
        control.sync(CodexSpeed.standard)
        assertEquals(CodexSpeed.standard, control.value)
    }

    @Test
    fun `a speed changed elsewhere replaces the one saved here`() = runTest {
        val control = control(Fake())
        control.load()
        control.select(CodexSpeed.fast)
        control.sync(CodexSpeed.codex)
        assertEquals(CodexSpeed.codex, control.value)
    }

    @Test
    fun `the default has no Standard`() = runTest {
        val server = Fake()
        val control = CodexSpeedControl(null, CodexSpeed.codex, server)
        control.load()
        assertEquals(listOf(true, false, true), listOf(CodexSpeed.codex, CodexSpeed.standard, CodexSpeed.fast).map(control::isEnabled))
        control.select(CodexSpeed.standard)
        assertEquals(0, server.writes)
    }

    @Test
    fun `the default is read and saved with the settings`() {
        val fake = FakeShepherd()
        try {
            var sent: String? = null
            fake.on("GET /api/settings/codex-speed", 200, """{"fastUnavailable":"model"}""")
            fake.onRequest("PATCH /api/settings") {
                sent = it.body?.utf8()
                MockResponse(body = """{"defaultCodexSpeed":"fast"}""")
            }
            val api = api(fake)
            assertEquals(SpeedChoices.Open(CodexSpeedOptions("model")), runBlocking { api.options(null) })
            assertEquals(Written.Done(CodexSpeed.fast), runBlocking { api.save(null, CodexSpeed.fast) })
            assertEquals("""{"defaultCodexSpeed":"fast"}""", sent)
        } finally {
            fake.close()
        }
    }

    private fun api(fake: FakeShepherd) =
        SpeedApi(shepherdApi(fake.url, OkHttpClient()), shepherdApi(fake.url, OkHttpClient().sendingOnce(REPLY_LIMIT))) {}

    @Test
    fun `what isn't known to be possible isn't offered`() = runTest {
        val failed = control(Fake(choices = null))
        failed.load()
        assertEquals("unknown", failed.options?.fastUnavailable)
        assertFalse(failed.isEnabled(CodexSpeed.fast))
        assertTrue(failed.isEnabled(CodexSpeed.standard))
        val server = Fake(SpeedChoices.Open(CodexSpeedOptions("sandboxed")))
        val sandboxed = control(server)
        sandboxed.load()
        sandboxed.select(CodexSpeed.fast)
        sandboxed.select(CodexSpeed.standard)
        assertEquals(0, server.writes)
    }

    @Test
    fun `one save at a time`() = runTest {
        val hold = CompletableDeferred<Written<CodexSpeed>>()
        val server = Fake().apply { answer = { hold.await() } }
        val control = control(server)
        control.load()
        launch { control.select(CodexSpeed.fast) }
        runCurrent()
        assertTrue(control.busy)
        control.select(CodexSpeed.codex)
        assertEquals(1, server.writes)
        hold.complete(Written.Done(CodexSpeed.fast))
        runCurrent()
        assertEquals(CodexSpeed.fast, control.value)
        assertFalse(control.busy)
    }

    @Test
    fun `on an older server the phone may look but not choose`() {
        val fake = FakeShepherd()
        try {
            val refused = """{"error":"operator_session_required"}"""
            fake.on("GET /api/sessions/s1/codex-speed", 403, refused)
            fake.on("PUT /api/sessions/s1/codex-speed", 403, refused)
            val api = api(fake)
            val control = CodexSpeedControl("s1", CodexSpeed.fast, api)
            runBlocking { control.load() }
            assertEquals(SpeedChoices.OperatorOnly, control.choices)
            assertFalse(CodexSpeed.entries.any(control::isEnabled))
            assertEquals(words(R.string.android_speed_operator_only), control.note)
            assertEquals(Written.Refused(null, "operator_session_required"), runBlocking { api.save("s1", CodexSpeed.codex) })
            fake.on("GET /api/sessions/s1/codex-speed", 200, """{"fastUnavailable":null}""")
            runBlocking { control.load() }
            assertTrue(control.isEnabled(CodexSpeed.fast))
        } finally {
            fake.close()
        }
    }
}
