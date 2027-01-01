package run.shepherd.android.epics

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixRequest
import run.shepherd.android.api.models.EpicAutoFixResult
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.server.BaseHold
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.LandingAction
import run.shepherd.android.server.Written

val noBlockers = EpicAutoBlockers(AgentProvider.claude, emptyList(), emptyList(), null)

/** Records what was asked of it. */
class FakeEpics : EpicServer {
    val reads = mutableListOf<String>()
    val writes = mutableListOf<String>()

    var epic: suspend (EpicKey) -> Epic = { epic193() }
    var drain: suspend () -> List<DrainStatus> = { listOf(drain(reason = null)) }
    var history: suspend () -> List<CompletedEpic> = { emptyList() }
    var blockers: suspend () -> EpicAutoBlockers = { noBlockers }
    var machines = listOf<SessionHost>()
    var patch: suspend () -> Written<Epic?> = { Written.Done(null) }
    var approve: suspend () -> Written<Epic?> = { Written.Done(null) }
    var fix: suspend () -> Written<EpicAutoFixResult> = { Written.Done(EpicAutoFixResult(null, noBlockers)) }
    var done: suspend () -> Written<Unit> = { Written.Done(Unit) }

    override suspend fun epic(key: EpicKey): Epic {
        reads += "epic ${key.parent}"
        return epic.invoke(key)
    }

    override suspend fun drain(): List<DrainStatus> {
        reads += "drain"
        return drain.invoke()
    }

    override suspend fun history(): List<CompletedEpic> {
        reads += "history"
        return history.invoke()
    }

    override suspend fun autoFix(key: EpicKey): EpicAutoBlockers {
        reads += "autoFix"
        return blockers()
    }

    override suspend fun machines(repo: String) = machines.also { reads += "machines" }

    override suspend fun patch(key: EpicKey, patch: EpicRunPatch, supersede: EpicServer.Supersede?): Written<Epic?> {
        writes += "patch ${key.parent} ${ShepherdJson.encodeToString(patch)}${supersede?.let { " $it" }.orEmpty()}"
        return patch()
    }

    override suspend fun approveNext(key: EpicKey): Written<Epic?> {
        writes += "approve ${key.parent}"
        return approve()
    }

    override suspend fun releaseClaim(repo: String, issue: Long) = done("release $issue")

    override suspend fun applyFix(key: EpicKey, request: EpicAutoFixRequest): Written<EpicAutoFixResult> {
        writes += "fix ${ShepherdJson.encodeToString(request)}"
        return fix()
    }

    override suspend fun overrideBase(key: EpicKey, hold: BaseHold) = done("override $hold")

    override suspend fun reworkBase(key: EpicKey) = done("rework")

    override suspend fun overrideBootstrap(repo: String) = done("bootstrap $repo")

    override suspend fun settle(key: EpicKey, action: LandingAction) = done("$action ${key.parent}")

    private suspend fun done(what: String): Written<Unit> {
        writes += what
        return done()
    }
}
