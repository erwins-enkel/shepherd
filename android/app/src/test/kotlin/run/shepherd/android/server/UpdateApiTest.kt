package run.shepherd.android.server

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.UpdateDirtyStatus
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.updates.RunnerAction
import run.shepherd.android.updates.UpdateStart

class UpdateApiTest {
    private val server = FakeShepherd()
    private val api = UpdateApi(shepherdApi(server.url, OkHttpClient()), shepherdApi(server.url, OkHttpClient().sendingOnce(REPLY_LIMIT))) {}

    @AfterTest fun stop() = server.close()

    @Test
    fun `an update starts, is refused, or finds other changes`() {
        fun start(code: Int, body: String, sig: String? = null): Written<UpdateStart> {
            server.on("POST /api/update", code, body)
            return runBlocking { api.start(sig) }
        }
        assertEquals(Written.Done(UpdateStart.Started), start(202, """{"ok":true}""", "s1"))
        assertEquals("""{"discard":true,"sig":"s1"}""", server.requests().single().second.body?.utf8())
        val stale = """{"error":"stale","dirty":{"dirty":true,"dirtyFiles":["M a"],"dirtyCount":1,"sig":"s2"}}"""
        assertEquals(Written.Done(UpdateStart.Stale(UpdateDirtyStatus(true, listOf("M a"), 1, "s2"))), start(409, stale))
        assertEquals(Written.Refused(null, "no update available"), start(409, refusal("no update available")))
        assertEquals(Written.Lost, start(409, "<html>"))
        assertEquals(Written.Lost, start(502, "bad gateway"))
    }

    @Test
    fun `a runner's update starts or is refused, with or without a reason`() {
        fun apply(code: Int, body: String): Written<Unit> {
            server.on("POST /api/herdr-update/restart", code, body)
            return runBlocking { api.apply(RunnerAction.RestartHerdr("0.9.3", null)) }
        }
        assertEquals(Written.Done(Unit), apply(202, """{"ok":true}"""))
        assertEquals(
            """{"confirmed":true,"installedVersion":"0.9.3","serverVersion":null}""",
            server.requests().single().second.body?.utf8(),
        )
        assertEquals(Written.Refused("runner_update_not_started"), apply(409, """{"ok":false}"""))
        assertEquals(Written.Refused("changed", "x"), apply(409, """{"ok":false,"error":"x","code":"changed"}"""))
        assertEquals(Written.Lost, apply(409, "<html>"))
    }
}
