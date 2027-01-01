package run.shepherd.android.server

import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.steers.SteerRules

/** What the saved steers need from the server. */
interface SteerServer {
    /** @throws ServerProblemException */
    suspend fun steers(): List<ComposeSteer>

    /** The name of each repo by its path, hidden ones included. @throws ServerProblemException */
    suspend fun repoNames(): Map<String, String>

    /** Replaces the whole list and returns it as the server keeps it. */
    suspend fun save(steers: List<ComposeSteer>): Written<List<ComposeSteer>>
}

class SteerApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : SteerServer {
    private suspend fun <T> reading(request: suspend () -> Response<T>): T =
        try {
            read(request)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    override suspend fun steers() = reading { api.listSteers() }

    override suspend fun repoNames() = reading { api.listRepos() }.repos.associate { it.path to it.name }

    override suspend fun save(steers: List<ComposeSteer>) =
        written(
            onSignInExpired,
            { once.saveSteers(steers.map(SteerRules::input)) },
            // The machine the steers come from is out of reach: they are read-only until it is back.
            { error -> if (error.code == "settings_source_unreachable") Written.Refused(error.code, error.error) else null },
        )
}
