package run.shepherd.android.repo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigDifferencesFieldsInner
import run.shepherd.android.api.models.RepoConfigLeader
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoConfigProjectWrite
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.api.models.RepoProjectPatch
import run.shepherd.android.api.models.RepoRoles as Roles
import run.shepherd.android.api.models.RepoRolesPatch
import run.shepherd.android.api.models.RepoRolesPending
import run.shepherd.android.api.models.RepoRolesResult
import run.shepherd.android.api.models.RepoSecret
import run.shepherd.android.herd.words
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.RepoSave
import run.shepherd.android.server.RepoServer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

private const val PATH = "/repos/calendar"
private const val SLUG = "owner/app"

private class FakeRepos : RepoServer {
    var config = config()
    var project = project(machine("mac", config()), machine("linux", null))
    var roles = RepoRolesResult(Roles("ann", null), null)
    var secrets = listOf<RepoSecret>()

    /** What the next writes end with instead of success. */
    var ends: RepoSave<Nothing>? = null
    var problem: Exception? = null
    var gate: CompletableDeferred<Unit>? = null

    /** What is asked, in its order: reads by name, writes with target and body. */
    val calls = mutableListOf<String>()
    val writes
        get() = calls.filter { it.startsWith("PUT") || it.startsWith("DELETE") }

    private suspend fun <T> read(name: String, value: () -> T): T {
        calls += name
        gate?.await()
        problem?.let { throw it }
        return value()
    }

    private suspend fun <T> write(call: String, done: () -> T): RepoSave<T> {
        calls += call
        gate?.await()
        return ends ?: RepoSave.Done(done())
    }

    override suspend fun repos() = read("repos") { listOf<Repo>() }

    override suspend fun config(path: String) = read("config") { config }

    override suspend fun saveConfig(path: String, patch: RepoConfigPatch): RepoSave<RepoConfig> = write("PUT $path ${body(patch)}") { config }

    override suspend fun project(slug: String): RepoConfigProject = read("project") { project }

    override suspend fun saveProject(slug: String, writer: String, patch: RepoProjectPatch) =
        write("PUT $writer ${body(patch)}") { RepoConfigProjectWrite(project.rules!!, "new", null, emptyList()) }

    override suspend fun saveMachine(slug: String, machine: String, patch: RepoMachinePatch) =
        write("PUT $machine ${body(patch)}") { config }

    override suspend fun roles(slug: String, machine: String) = read("roles") { roles }

    override suspend fun saveRoles(slug: String, machine: String, patch: RepoRolesPatch) = write("PUT $machine ${body(patch)}") { roles }

    override suspend fun secrets(path: String) = read("secrets") { secrets }

    override suspend fun putSecret(path: String, name: String, value: String) =
        write("PUT $name $value") { secrets = listOf(RepoSecret(name, 1.0, null)) }

    override suspend fun deleteSecret(path: String, name: String) =
        write("DELETE $name") { secrets = secrets.filter { it.name != name } }
}

/** The behaviour in `IOSRepoSettingsTests.swift` and `IOSRepoResolutionTests.swift`, and what Android adds. */
@OptIn(ExperimentalCoroutinesApi::class)
class RepoStateTest {
    private val server = FakeRepos()
    private val partly = RepoSave.Unclear("push failed")
    private val unclear = listOf(partly, RepoSave.Unclear())
    private val untouched = listOf(RepoSave.Refused("x", "no"), RepoSave.Offline)
    private val offline = ServerProblemException(ServerProblem.Unreachable)
    private val on = JsonPrimitive(true)

    private fun TestScope.repos(scope: CoroutineScope = backgroundScope) = ServerRepos(server, scope) { 5 }

    private fun TestScope.settings() = repos().settings(PATH).also { loaded(it) }

    private fun TestScope.project() = repos().project(SLUG).also { loaded(it) }

    private fun TestScope.loaded(state: RepoState<*>) {
        state.load()
        runCurrent()
    }

    @Test
    fun `a level is saved once and the server's answer shown`() = runTest {
        val settings = settings()
        server.config = config("criticEnabled" to true)
        settings.select(AutonomyLevel.Full)
        settings.select(AutonomyLevel.Review)
        assertFalse(settings.value!!.criticEnabled, "Not before the server says so")
        runCurrent()
        val sent =
            """{"criticEnabled":true,"autoAddressEnabled":true,"autopilotEnabled":true,"autoDrainEnabled":true,"autoMergeEnabled":true,"draftMode":false}"""
        assertEquals(listOf("PUT $PATH $sent"), server.writes)
        assertEquals(server.config, settings.value)
        assertTrue(settings.editable)
    }

    @Test
    fun `a local-only repository has no levels that need a forge`() = runTest {
        server.config = config("repoMode" to "lightweight")
        val settings = settings()
        AutonomyLevel.entries.filter { it.needsForge }.forEach(settings::select)
        runCurrent()
        assertEquals(emptyList(), server.writes)
        settings.select(AutonomyLevel.Review)
        runCurrent()
        assertEquals(1, server.writes.size)
    }

    @Test
    fun `without an answer nothing is shown or saved`() = runTest {
        server.problem = RefusedException("insufficient_scope")
        val settings = settings()
        assertNull(settings.value)
        assertEquals(ReadProblem.Refused("insufficient_scope"), settings.loadProblem)
        settings.select(AutonomyLevel.Full)
        runCurrent()
        assertEquals(emptyList(), server.writes)
        server.problem = null
        loaded(settings)
        assertNotNull(settings.value)
        assertNull(settings.loadProblem)
    }

    @Test
    fun `values that may be out of date can't be changed`() = runTest {
        val settings = settings()
        server.problem = offline
        loaded(settings)
        assertNotNull(settings.value)
        assertFalse(settings.editable)
        settings.select(AutonomyLevel.Full)
        runCurrent()
        assertEquals(emptyList(), server.writes)
    }

    @Test
    fun `a refused or offline save leaves the value and reads nothing`() = runTest {
        for ((end, problem) in untouched.zip(listOf(SaveProblem.Refused("no"), SaveProblem.Offline))) {
            val settings = settings()
            val before = settings.value
            server.calls.clear()
            server.ends = end
            settings.save(RepoConfigPatch(hidden = true))
            runCurrent()
            assertEquals(problem, settings.saveProblem)
            assertEquals(before, settings.value)
            assertEquals(1, server.calls.size)
            assertTrue(settings.editable)
        }
    }

    @Test
    fun `after an unclear save the value and its pull request are read, and nothing is sent again`() = runTest {
        for (end in unclear) for (readFails in listOf(false, true)) {
            server.config = config()
            server.problem = null
            val settings = settings()
            server.calls.clear()
            server.ends = end
            server.config = config("pendingRepoConfig" to mapOf("number" to 7, "url" to waiting.url, "changes" to mapOf("criticEnabled" to true)))
            if (readFails) server.problem = offline
            settings.save(RepoConfigPatch(criticEnabled = true))
            runCurrent()
            assertEquals(SaveProblem.Unclear(end.reason), settings.saveProblem)
            assertEquals(listOf("""PUT $PATH {"criticEnabled":true}""", "config"), server.calls)
            assertEquals(!readFails, settings.editable)
            assertEquals(if (readFails) null else waiting, settings.value!!.pendingRepoConfig)
            // It stays while the operator looks for the pull request.
            server.problem = null
            loaded(settings)
            assertEquals(SaveProblem.Unclear(end.reason), settings.saveProblem)
            settings.dismissSaveProblem()
            assertNull(settings.saveProblem)
        }
    }

    @Test
    fun `a closed connection takes no late answer`() = runTest {
        for (write in listOf(false, true)) {
            val scope = backgroundScope + Job()
            val settings = repos(scope).settings(PATH)
            if (write) loaded(settings)
            val before = settings.value
            server.gate = CompletableDeferred()
            if (write) settings.save(RepoConfigPatch(hidden = true)) else settings.load()
            runCurrent()
            server.config = config("hidden" to true)
            scope.cancel()
            server.gate?.complete(Unit)
            server.gate = null
            runCurrent()
            assertEquals(before, settings.value)
        }
    }

    @Test
    fun `a machine's patch fits the local route`() = runTest {
        val settings = settings()
        settings.saveMachine(RepoMachinePatch(epicClaimAutoRelease = true))
        runCurrent()
        assertEquals(listOf("""PUT $PATH {"epicClaimAutoRelease":true}"""), server.writes)
    }

    @Test
    fun `rules are saved by a machine that can, in one commit`() = runTest {
        server.project = project(machine("linux", null), machine("mac", config()))
        val project = project()
        assertEquals("mac", project.writer?.instanceId)
        assertEquals("linux", project.machine?.instanceId)
        assertEquals(mapOf("linux" to 5L), project.offlineSince)
        project.edit(RepoRule.Critic, on)
        project.edit(RepoRule.PlanGate, on)
        assertEquals(emptyList(), server.writes)
        assertFalse(project.value!!.rules!!.criticEnabled)
        server.problem = offline
        project.saveRules()
        runCurrent()
        assertEquals(listOf("""PUT mac {"rules":{"criticEnabled":true,"planGateEnabled":true}}"""), server.writes)
        assertEquals("new", project.receipt?.repoConfigCommit)
        assertEquals(emptyList(), project.draft?.changes, "Saved, although the read after it failed")
        project.saveRules()
        runCurrent()
        assertEquals(1, server.writes.size)
    }

    @Test
    fun `changed rules outlive a failed save, and a discard drops them`() = runTest {
        for (end in untouched + unclear) {
            val project = project()
            project.edit(RepoRule.Critic, on)
            server.ends = end
            project.saveRules()
            runCurrent()
            assertEquals(listOf(RepoRule.Critic), project.draft?.changes?.map { it.rule })
            assertNotNull(project.saveProblem)
            project.discard()
            assertEquals(emptyList(), project.draft?.changes)
            assertNull(project.saveProblem)
        }
    }

    @Test
    fun `after an unclear commit the draft stays over what was read`() = runTest {
        for (end in unclear) for (readFails in listOf(false, true)) {
            server.problem = null
            server.project = project(machine("mac", null), machine("linux", config()))
            val project = project()
            project.edit(RepoRule.Critic, on)
            project.edit(RepoRule.PlanGate, on)
            server.calls.clear()
            server.ends = end
            // Only the machine that saved knows of the pull request.
            val saved = config("pendingRepoConfig" to mapOf("number" to 7, "url" to waiting.url, "changes" to mapOf("criticEnabled" to true)))
            server.project = project(machine("mac", null), machine("linux", saved), rules = rules("planGateEnabled" to true))
            if (readFails) server.problem = offline
            project.saveRules()
            runCurrent()
            assertEquals(2, server.calls.size)
            assertEquals(1, server.writes.size)
            assertEquals(SaveProblem.Unclear(end.reason), project.saveProblem)
            val left = if (readFails) listOf(RepoRule.Critic, RepoRule.PlanGate) else listOf(RepoRule.Critic)
            assertEquals(left, project.draft?.changes?.map { it.rule })
            assertEquals(if (readFails) null else waiting, project.pending)
            assertEquals(!readFails, project.rulesEditable)
        }
    }

    @Test
    fun `a new lead machine has to be reachable and is all that is sent`() = runTest {
        val leader = RepoConfigLeader("linux", "Linux", false)
        server.project = project(machine("linux", null), machine("mac", config()), leader = leader)
        val project = project()
        project.edit(RepoRule.Critic, on)
        project.beginLeader()
        assertEquals("linux", project.nextLeader)
        project.saveLeader()
        runCurrent()
        assertEquals(emptyList(), server.writes)
        project.pickLeader("mac")
        project.saveLeader()
        runCurrent()
        assertEquals(listOf("""PUT mac {"leitrechner":"mac"}"""), server.writes)
        assertNull(project.nextLeader)
        assertEquals(1, project.draft?.changes?.size, "Changed rules are still to be saved")
    }

    @Test
    fun `a failed merge keeps the selection and sends the same again`() = runTest {
        server.project = project(machine("mac", config()), machine("linux", config("criticEnabled" to true)))
        for (end in listOf(untouched.first(), partly)) {
            val project = project()
            project.beginMerge()
            project.saveMerge()
            project.select(RepoRule.Critic, "mac")
            server.calls.clear()
            server.ends = end
            project.saveMerge()
            runCurrent()
            assertEquals(mapOf(RepoRule.Critic to "mac"), project.merge?.selections)
            server.ends = null
            project.saveMerge()
            runCurrent()
            assertEquals(2, server.writes.size)
            assertEquals(1, server.writes.toSet().size)
            assertNull(project.merge)
        }
    }

    @Test
    fun `a machine value is saved on the machine it is shown for`() = runTest {
        val project = project()
        project.pickMachine("linux")
        project.saveMachine(RepoMachinePatch(maxAuto = 2))
        runCurrent()
        assertEquals(emptyList(), server.writes, "It is offline")
        project.pickMachine("mac")
        server.config = config("maxAuto" to 2)
        project.edit(RepoRule.Critic, on)
        project.saveMachine(RepoMachinePatch(maxAuto = 2))
        runCurrent()
        assertEquals(listOf("""PUT mac {"maxAuto":2}"""), server.writes)
        assertEquals(2, project.machine?.config?.maxAuto)
        assertEquals(1, project.draft?.changes?.size)
    }

    @Test
    fun `the status counts a differing rule once`() {
        val shared = project(machine("mac", config()), commit = "abc")
        assertEquals(words(R.string.native_repo_rules_shared), RepoProject.status(shared))
        val open = shared.copy(repoConfigCommit = null)
        assertEquals(words(R.string.native_repo_not_shared), RepoProject.status(open))
        val fields = listOf("mac" to false, "linux" to true).map { (id, value) -> RepoConfigDifferencesFieldsInner(id, mapOf("criticEnabled" to JsonPrimitive(value))) }
        val differs = open.copy(differences = open.differences.copy(fields = fields))
        assertEquals(words(R.string.native_repo_differences, 1), RepoProject.status(differs))
        assertEquals(words(R.string.native_repo_local_only), RepoProject.status(project(machine("mac", config("repoMode" to "lightweight")))))
    }

    @Test
    fun `responsibilities go by an open pull request and can be cleared`() = runTest {
        server.roles = RepoRolesResult(Roles("ann", null), null, pending = RepoRolesPending(3, null, Roles("bob", "cy")))
        val roles = repos().roles(SLUG, "mac").also { loaded(it) }
        assertEquals("bob" to "cy", roles.reviewer to roles.merger)
        roles.typeReviewer("bob ")
        assertFalse(roles.changed)
        roles.typeReviewer("")
        roles.save()
        runCurrent()
        assertEquals(listOf("""PUT mac {"reviewer":null,"merger":"cy"}"""), server.writes)
        assertEquals("bob", roles.reviewer, "The server's answer counts")
    }

    @Test
    fun `typed responsibilities outlive every save that failed`() = runTest {
        for (end in untouched + unclear) for (readFails in listOf(false, true)) {
            server.problem = null
            server.roles = RepoRolesResult(Roles("ann", null), null)
            val roles = repos().roles(SLUG, "mac").also { loaded(it) }
            roles.typeReviewer("dora")
            server.calls.clear()
            server.ends = end
            val pending = RepoRolesPending(3, null, Roles("eve", null))
            server.roles = server.roles.copy(pending = pending)
            if (readFails) server.problem = offline
            roles.save()
            runCurrent()
            val read = end in unclear
            assertEquals(if (read) 2 else 1, server.calls.size)
            assertEquals("dora", roles.reviewer)
            assertEquals(pending.takeIf { read && !readFails }, roles.value?.pending)
            assertEquals(!(read && readFails), roles.editable)
        }
    }

    @Test
    fun `a secret is checked first, sent once and then forgotten`() = runTest {
        val secrets = repos().secrets(PATH)
        secrets.add()
        assertNull(secrets.error, "Nothing is checked before the list is known")
        secrets.load()
        runCurrent()
        secrets.typeName("1BAD")
        secrets.typeValue("x")
        secrets.add()
        assertEquals(words(R.string.automation_secrets_err_name), secrets.error)
        secrets.typeName("NPM_TOKEN")
        secrets.typeValue("\r\n")
        secrets.add()
        assertEquals(words(R.string.automation_secrets_err_value), secrets.error)
        assertEquals(emptyList(), server.writes)
        secrets.typeValue("s3cret\n")
        secrets.add()
        runCurrent()
        assertEquals(listOf("PUT NPM_TOKEN s3cret\n"), server.writes)
        assertEquals("" to "", secrets.name to secrets.value)
        assertEquals(Feedback(words(R.string.automation_secrets_saved, "NPM_TOKEN"), Feedback.Tone.Done), secrets.feedback)
        secrets.typeName("NPM_TOKEN")
        secrets.typeValue("again")
        secrets.add()
        assertEquals(words(R.string.automation_secrets_err_exists), secrets.error)
        secrets.leave()
        assertEquals("" to "", secrets.name to secrets.value)
    }

    @Test
    fun `a refused secret keeps its value for another try`() = runTest {
        server.secrets = listOf(RepoSecret("A", 1.0, 2.0))
        val secrets = repos().secrets(PATH).also { it.load() }
        runCurrent()
        val texts =
            mapOf(
                "invalid-value" to words(R.string.automation_secrets_err_invalid_value, "A"),
                "insufficient_scope" to words(R.string.automation_secrets_err_scope),
                "unavailable" to words(R.string.automation_secrets_err_unavailable),
                "the value was v" to words(R.string.automation_secrets_save_failed, "A"),
            )
        secrets.openReplace("A")
        secrets.typeNewValue("v")
        for ((code, text) in texts) {
            server.ends = RepoSave.Refused(null, code)
            secrets.replace()
            runCurrent()
            assertEquals(text, secrets.feedback?.text)
            assertEquals("A" to "v", secrets.replacing to secrets.newValue)
        }
        server.ends = RepoSave.Unclear()
        secrets.replace()
        runCurrent()
        assertEquals(words(R.string.android_repo_secret_unconfirmed, "A"), secrets.feedback?.text)
        assertEquals("v", secrets.newValue)
        server.ends = null
        secrets.replace()
        runCurrent()
        assertNull(secrets.replacing)
        assertEquals("", secrets.newValue)
        secrets.delete("A")
        runCurrent()
        assertEquals(emptyList(), secrets.list)
    }

    @Test
    fun `secrets that can't be read are not none`() = runTest {
        server.problem = offline
        val secrets = repos().secrets(PATH).also { it.load() }
        runCurrent()
        assertTrue(secrets.loadFailed)
        assertNull(secrets.list)
        secrets.typeName("A")
        secrets.typeValue("v")
        secrets.add()
        runCurrent()
        assertEquals(emptyList(), server.writes)
        assertEquals("v", secrets.value)
    }
}
