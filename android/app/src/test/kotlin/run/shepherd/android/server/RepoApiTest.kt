package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.api.models.RepoProjectPatch
import run.shepherd.android.api.models.RepoRolesPatch
import run.shepherd.android.api.models.RepoRulesPatch
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.repo.body
import run.shepherd.android.repo.config
import run.shepherd.android.repo.machine
import run.shepherd.android.repo.project

class RepoApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0
    private val api = RepoApi(shepherdApi(server.url, http), shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))) { expired++ }

    private val settings = "/api/repo-config"
    private val project = "$settings/project"
    private val slug = "owner/app"

    @AfterTest fun stop() = server.close()

    private fun <T> call(block: suspend RepoApi.() -> T): T = runBlocking { api.block() }

    /** Its query and body. */
    private fun sent(): Pair<Map<String, String?>, String?> =
        server.requests().single().second.let { request ->
            request.url.queryParameterNames.associateWith(request.url::queryParameter) to request.body?.utf8()
        }

    private val save: suspend RepoApi.() -> RepoSave<*> = { saveConfig("/repos/a", RepoConfigPatch(hidden = true)) }
    private val saveProject: suspend RepoApi.() -> RepoSave<*> = { saveProject(slug, "mac", RepoProjectPatch()) }
    private val saveRoles: suspend RepoApi.() -> RepoSave<*> = { saveRoles(slug, "mac", RepoRolesPatch(null, "ann")) }

    @Test
    fun `reads say what they read and pass on a refusal`() {
        server.on("GET $settings", 200, body(config()))
        assertEquals(config(), call { config("/repos/a") })
        assertEquals(mapOf("repo" to "/repos/a"), sent().first)
        val known = project(machine("mac", config()))
        server.on("GET $project", 200, body(known))
        assertEquals(known, call { project(slug) })
        assertEquals(mapOf("remoteSlug" to slug), sent().first)
        server.on("GET $project", 404, refusal("repo_not_found"))
        assertEquals("repo_not_found", assertFailsWith<RefusedException> { call { project(slug) } }.reason)
        for ((code, body) in listOf(500 to refusal("x"), 404 to "<html>", 200 to "<html>")) {
            server.on("GET $project", code, body)
            assertFailsWith<ServerProblemException> { call { project(slug) } }
        }
        assertEquals(0, expired)
        server.on("GET $project", 401, refusal("unauthorized"))
        assertFailsWith<RefusedException> { call { project(slug) } }
        assertEquals(1, expired)
    }

    @Test
    fun `writes name their target and send only what changed`() {
        server.on("PUT $settings", 200, body(config()))
        assertEquals(RepoSave.Done(config()), call { saveConfig("/repos/a", RepoConfigPatch(hidden = true)) })
        assertEquals(mapOf("repo" to "/repos/a") to """{"hidden":true}""", sent())
        server.on("PUT $settings/machine", 200, body(config()))
        call { saveMachine(slug, "mac", RepoMachinePatch(maxAuto = 3)) }
        val mac = mapOf("remoteSlug" to slug, "instanceId" to "mac")
        assertEquals(mac to """{"maxAuto":3}""", sent())
        for ((patch, body) in
            listOf(
                RepoProjectPatch(rules = RepoRulesPatch(criticEnabled = true)) to """{"rules":{"criticEnabled":true}}""",
                RepoProjectPatch(leitrechner = JsonNull) to """{"leitrechner":null}""",
            )) {
            call { saveProject(slug, "mac", patch) }
            assertEquals(mac to body, sent())
        }
        call(saveRoles)
        assertEquals(mac to """{"reviewer":null,"merger":"ann"}""", sent())
    }

    @Test
    fun `only an answer that says so means that nothing was done`() {
        val offline = """{"error":"machine unreachable","code":"machine_unreachable","reason":"disconnected"}"""
        val cases =
            listOf(
                Triple(400, refusal("bad"), RepoSave.Refused(null, "bad")),
                Triple(502, offline, RepoSave.Refused("machine_unreachable", "machine unreachable")),
                Triple(502, offline.replace("disconnected", "timeout"), RepoSave.Unclear()),
                Triple(500, refusal("boom"), RepoSave.Unclear()),
                Triple(500, refusal("store-error"), RepoSave.Unclear()),
                Triple(404, "<html>", RepoSave.Unclear()),
            )
        for ((code, body, expected) in cases) {
            server.on("PUT $settings", code, body)
            assertEquals(expected, call(save))
        }
    }

    @Test
    fun `a write the server gave up on may have been done in part`() {
        val rules = """{"error":"PR lookup failed","code":"repo_config_write_failed"}"""
        // Directly, and passed on from a connected machine.
        for ((route, write) in listOf(settings to save, project to saveProject)) {
            server.on("PUT $route", 502, rules)
            assertEquals(RepoSave.Unclear("PR lookup failed"), call(write))
        }
        server.on("PUT $settings/roles", 502, """{"error":"push rejected","code":"repo_roles_write_failed"}""")
        assertEquals(RepoSave.Unclear("push rejected"), call(saveRoles))
    }

    @Test
    fun `a write without an answer is not repeated`() {
        server.on("PUT $settings") { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        assertEquals(RepoSave.Unclear(), call(save))
        assertEquals(1, server.requests().size)
    }

    @Test
    fun `secrets are written and deleted by name`() {
        val route = "/api/repo-secrets"
        server.on("GET $route", 200, """{"secrets":[{"name":"A","updatedAt":1,"lastInjectedAt":null}]}""")
        assertEquals(listOf("A"), call { secrets("/repos/a") }.map { it.name })
        sent()
        server.on("PUT $route", 200, """{"secret":{"name":"A","updatedAt":1}}""")
        val saved = call { putSecret("/repos/a", "A", "s3cret\n") }
        assertEquals(mapOf("repo" to "/repos/a") to """{"name":"A","value":"s3cret\n"}""", sent())
        server.on("DELETE $route", 200, """{"ok":true,"deleted":true}""")
        call { deleteSecret("/repos/a", "A") }
        assertEquals(mapOf("repo" to "/repos/a", "name" to "A"), sent().first)
        for ((code, error) in listOf(503 to "unavailable", 503 to "agent secrets unavailable", 500 to "store-error", 413 to "invalid-value")) {
            server.on("PUT $route", code, refusal(error))
            assertEquals(RepoSave.Refused(null, error), call { putSecret("/repos/a", "A", "s3cret") })
        }
        assertFalse("s3cret" in saved.toString())
    }
}
