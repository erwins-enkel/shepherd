package run.shepherd.android.server

import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedRequest
import run.shepherd.android.api.models.DefaultCodexSpeed
import run.shepherd.android.api.models.SettingsPatch
import run.shepherd.android.speed.CodexSpeedControl
import run.shepherd.android.speed.SpeedChoices
import run.shepherd.android.speed.SpeedServer

class SpeedApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : SpeedServer {
    override suspend fun options(id: String?): SpeedChoices {
        val response = answer { if (id == null) api.getDefaultCodexSpeedOptions() else api.getSessionCodexSpeedOptions(id) }
        response.body()?.takeIf { response.isSuccessful }?.let { return SpeedChoices.Open(it) }
        val refusal = response.refusal()
        if (response.code() == 401 && refusal != null) onSignInExpired()
        if (refusal?.error == CodexSpeedControl.OPERATOR_ONLY) return SpeedChoices.OperatorOnly
        throw ServerProblemException(ServerProblem.NotShepherd)
    }

    override suspend fun save(id: String?, speed: CodexSpeed): Written<CodexSpeed> {
        if (id != null)
            return written(onSignInExpired, { once.putSessionCodexSpeed(id, CodexSpeedRequest(speed)) }).map { it.codexSpeed ?: speed }
        val default = if (speed == CodexSpeed.fast) DefaultCodexSpeed.fast else DefaultCodexSpeed.codex
        return written(onSignInExpired, { once.patchSettings(SettingsPatch(defaultCodexSpeed = default)) })
            .map { it.defaultCodexSpeed?.asSpeed() ?: speed }
    }
}

fun DefaultCodexSpeed.asSpeed(): CodexSpeed = if (this == DefaultCodexSpeed.fast) CodexSpeed.fast else CodexSpeed.codex
