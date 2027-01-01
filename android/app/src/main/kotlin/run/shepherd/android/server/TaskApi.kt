package run.shepherd.android.server

import java.io.File
import java.io.IOException
import kotlin.time.Duration.Companion.seconds
import kotlin.time.toJavaDuration
import kotlinx.serialization.SerializationException
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.RequestBody
import okio.BufferedSink
import okio.source
import retrofit2.HttpException
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DiagnosticsSnapshot
import run.shepherd.android.api.models.EpicListing
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.InitEmptyCommitRequest
import run.shepherd.android.api.models.IssueListing
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.SlashCommand
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.client.createSessionResult
import run.shepherd.android.machines.MachineRefusal

/** What became of a start. */
sealed interface StartResult {
    /** The session runs, on another machine if it has a host. */
    data class Started(val session: Session) : StartResult

    /** Nothing was started; the task waits on the server. */
    data class Held(val task: HeldTask) : StartResult

    data class Failed(val problem: StartProblem) : StartResult
}

sealed interface StartProblem {
    /**
     * Shepherd said no, in its own words. Nothing was started. [invalid]: it didn't accept the request itself.
     * [machine]: no machine takes the task, or the chosen one doesn't.
     */
    data class Refused(val reason: String, val invalid: Boolean = false, val machine: MachineRefusal? = null) : StartProblem

    /** The request didn't get to a Shepherd. */
    data class NotReached(val problem: ServerProblem) : StartProblem

    /** The request left, and there is no clear answer to it. */
    data object MayHaveStarted : StartProblem

    /** The start was cut off and its key is used up. The task may be running, and another start is a second one. */
    data object Interrupted : StartProblem

    /** The operator cancelled it in time. Nothing runs, and its key is used up. */
    data object Canceled : StartProblem

    /** The server doesn't accept the token any more. */
    data object SignInExpired : StartProblem
}

sealed interface UploadProblem {
    data object TooLarge : UploadProblem

    /** It couldn't be copied to this app, or the copy is incomplete. */
    data object Unreadable : UploadProblem

    data class Refused(val reason: String) : UploadProblem

    data class Server(val problem: ServerProblem) : UploadProblem
}

class UploadException(val problem: UploadProblem) : Exception(problem.toString())

/** Shepherd refused, in its own words. */
class RefusedException(val reason: String) : Exception("refused")

/** What starting a task needs from the server. */
interface TaskServer {
    /** Without the hidden ones. @throws ServerProblemException, like every read here */
    suspend fun repos(): List<Repo>

    suspend fun settings(): Settings

    suspend fun limits(): UsageLimits

    /** What the server last found out about itself. */
    suspend fun diagnostics(): DiagnosticsSnapshot

    suspend fun repoConfig(repo: String): RepoConfig

    suspend fun branches(repo: String): BranchListing

    suspend fun branchStatus(repo: String, branch: String): BranchStatus

    /** A listing with an `error` is a failure too. */
    suspend fun issues(repo: String): IssueListing

    /** Which issues are epics, and which belong to one. */
    suspend fun epics(repo: String): EpicListing

    /** What [provider] knows in the repo. */
    suspend fun commands(repo: String, provider: AgentProvider): List<SlashCommand>

    /** Creates the first commit of an empty repo. @throws ServerProblemException or [RefusedException] */
    suspend fun createFirstCommit(repo: String, branch: String)

    /** Starts at most one task per [key], however often it is sent. */
    suspend fun create(request: CreateSessionRequest, spawnId: String, key: String): StartResult

    /**
     * Asks to give up the start [spawnId]. False when there is nothing left to give up: the agent came first, or the
     * server doesn't know the start. Only the answer of [create] tells what became of it.
     */
    suspend fun cancel(spawnId: String): Boolean

    /** Returns the file's path on the server. [onProgress] gets the bytes sent so far. @throws UploadException */
    suspend fun upload(file: File, name: String, type: String?, onProgress: (Long) -> Unit): String
}

class TaskApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val creates: DefaultApi,
    /** Built on [forUploads]. */
    private val uploads: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : TaskServer {
    private suspend fun <T> reading(request: suspend () -> Response<T>): T =
        try {
            read(request)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    override suspend fun repos() = reading { api.listRepos() }.repos.filter { !it.hidden }

    override suspend fun settings() = reading { api.getSettings() }

    override suspend fun limits() = reading { api.getUsageLimits() }.limits

    override suspend fun diagnostics() = reading { api.getDiagnostics() }

    override suspend fun repoConfig(repo: String) = reading { api.getRepoConfig(repo) }

    override suspend fun branches(repo: String) = reading { api.listBranches(repo) }

    override suspend fun branchStatus(repo: String, branch: String) = reading { api.getBranchStatus(repo, branch) }

    override suspend fun issues(repo: String) = reading { api.listIssues(repo) }

    override suspend fun epics(repo: String) = reading { api.listEpics(repo) }

    override suspend fun commands(repo: String, provider: AgentProvider) = reading { api.listCommands(repo, provider) }.commands

    override suspend fun createFirstCommit(repo: String, branch: String) {
        val response = answer { api.initEmptyCommit(InitEmptyCommitRequest(repo, branch)) }
        if (response.isSuccessful) return
        val reason = response.shepherdError() ?: throw ServerProblemException(ServerProblem.NotShepherd)
        if (response.code() == 401) onSignInExpired()
        throw RefusedException(reason)
    }

    override suspend fun create(request: CreateSessionRequest, spawnId: String, key: String): StartResult {
        val problem =
            try {
                return when (val result = creates.createSessionResult(request, spawnId, key)) {
                    is CreateSessionResult.Created -> StartResult.Started(result.session)
                    is CreateSessionResult.Held -> StartResult.Held(result.task)
                }
            } catch (e: HttpException) {
                problem(e)
            } catch (_: SerializationException) {
                // It was a success, but not one this app can read.
                StartProblem.MayHaveStarted
            } catch (e: IOException) {
                if (e.answerLost()) StartProblem.MayHaveStarted else StartProblem.NotReached(ServerProblem.Unreachable)
            }
        return StartResult.Failed(problem)
    }

    override suspend fun cancel(spawnId: String): Boolean {
        val response = answer { api.cancelSpawn(spawnId) }
        if (response.code() == 404 && response.shepherdError() != null) return false
        return reading { response }.canceled
    }

    private fun problem(e: HttpException): StartProblem {
        val refusal = e.response()?.refusal()
        return when {
            // Something in between gave up waiting, or failed on its own.
            refusal == null && e.code() >= 500 -> StartProblem.MayHaveStarted
            refusal == null -> StartProblem.NotReached(ServerProblem.NotShepherd)
            refusal.code == "remote_dispatch_unknown" -> StartProblem.MayHaveStarted
            refusal.code == "dispatch_interrupted" || refusal.code == "remote_dispatch_cancel_pending" ->
                StartProblem.Interrupted
            refusal.code == "spawn_canceled" -> StartProblem.Canceled
            e.code() == 401 -> {
                onSignInExpired()
                StartProblem.SignInExpired
            }
            else -> StartProblem.Refused(refusal.error, invalid = e.code() == 400, machine = refusal.placement)
        }
    }

    override suspend fun upload(file: File, name: String, type: String?, onProgress: (Long) -> Unit) =
        uploads.upload(file, name, type, null, onSignInExpired, onProgress)
}

/**
 * Sends a file through a client built on [forUploads] and returns its path on the server: next to the work of
 * [session], or without one where new tasks find it. @throws UploadException
 */
internal suspend fun DefaultApi.upload(
    file: File,
    name: String,
    type: String?,
    session: String?,
    onSignInExpired: () -> Unit,
    onProgress: (Long) -> Unit,
): String {
    val part = MultipartBody.Part.createFormData("file", name, FileBody(file, type?.toMediaTypeOrNull(), onProgress))
    val response =
        try {
            uploadFile(part, session)
        } catch (_: SerializationException) {
            throw UploadException(UploadProblem.Server(ServerProblem.NotShepherd))
        } catch (_: IOException) {
            throw UploadException(
                if (file.exists()) UploadProblem.Server(ServerProblem.Unreachable) else UploadProblem.Unreadable
            )
        }
    response.body()?.takeIf { response.isSuccessful }?.let { return it.path }
    val refusal = response.shepherdError()
    if (response.code() == 401 && refusal != null) onSignInExpired()
    throw UploadException(
        when {
            response.code() == 413 -> UploadProblem.TooLarge
            refusal != null -> UploadProblem.Refused(refusal)
            response.code() >= 500 -> UploadProblem.Server(ServerProblem.ServerFailure(response.code()))
            else -> UploadProblem.Server(ServerProblem.NotShepherd)
        }
    )
}

/** A file that tells how much of it was sent. OkHttp may write it again, and the count then restarts. */
private class FileBody(private val file: File, private val type: MediaType?, private val onProgress: (Long) -> Unit) :
    RequestBody() {
    override fun contentType() = type

    override fun contentLength() = file.length()

    override fun writeTo(sink: BufferedSink) {
        file.source().use { source ->
            var sent = 0L
            onProgress(sent)
            while (true) {
                val count = source.read(sink.buffer, CHUNK)
                if (count == -1L) break
                sink.emitCompleteSegments()
                sent += count
                onProgress(sent)
            }
        }
    }

    private companion object {
        const val CHUNK = 64L * 1024
    }
}

/** Beyond the 255 seconds after which the server itself gives up on a start. */
internal val CREATE_LIMIT = 270.seconds

/** However long an upload takes, it goes on while bytes move. The server waits as long (slowRequestTimeoutSec). */
internal fun OkHttpClient.forUploads(): OkHttpClient =
    newBuilder()
        .callTimeout(0.seconds.toJavaDuration())
        .writeTimeout(120.seconds.toJavaDuration())
        .readTimeout(120.seconds.toJavaDuration())
        .build()
