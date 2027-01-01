package run.shepherd.android.speed

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedOptions
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** What the server lets this phone choose from. */
sealed interface SpeedChoices {
    data object Loading : SpeedChoices

    data class Open(val options: CodexSpeedOptions) : SpeedChoices

    /** The server takes the speed only from someone who signed in with the password, not from a paired phone. */
    data object OperatorOnly : SpeedChoices
}

interface SpeedServer {
    /** @throws ServerProblemException */
    suspend fun options(id: String): SpeedChoices

    /** Returns what was saved. */
    suspend fun save(id: String, speed: CodexSpeed): Written<CodexSpeed>
}

/** The speed of one Codex session (`CodexSpeedControl.swift`). Used on the main thread. */
class CodexSpeedControl(private val id: String, value: CodexSpeed, private val server: SpeedServer) {
    private var configured by mutableStateOf(value)
    private var saved by mutableStateOf<CodexSpeed?>(null)

    var choices by mutableStateOf<SpeedChoices>(SpeedChoices.Loading)
        private set

    var busy by mutableStateOf(false)
        private set

    var failure by mutableStateOf<Words?>(null)
        private set

    val value: CodexSpeed
        get() = saved ?: configured

    val options: CodexSpeedOptions?
        get() = (choices as? SpeedChoices.Open)?.options

    /** Why Fast isn't offered. */
    val note: Words?
        get() =
            when (val now = choices) {
                SpeedChoices.Loading -> words(R.string.codex_speed_checking)
                SpeedChoices.OperatorOnly -> words(R.string.android_speed_operator_only)
                is SpeedChoices.Open -> now.options.fastUnavailable?.let(CodexSpeedRules::reason)
            }

    fun isEnabled(speed: CodexSpeed): Boolean {
        if (choices == SpeedChoices.OperatorOnly) return false
        val options = options
        return when (speed) {
            CodexSpeed.codex -> true
            CodexSpeed.standard -> options != null && options.fastUnavailable != CodexSpeedRules.SANDBOXED
            CodexSpeed.fast -> options != null && options.fastUnavailable == null
            CodexSpeed.unknown_default_open_api -> false
        }
    }

    /** What the session list says now. */
    fun sync(value: CodexSpeed) {
        if (configured == value) return
        configured = value
        saved = null
    }

    suspend fun load() {
        choices = SpeedChoices.Loading
        choices =
            try {
                server.options(id)
            } catch (_: ServerProblemException) {
                // Nothing is known about Fast, so it isn't offered.
                SpeedChoices.Open(CodexSpeedOptions("unknown"))
            }
    }

    suspend fun select(speed: CodexSpeed) {
        if (busy || !isEnabled(speed)) return
        busy = true
        failure = null
        try {
            when (val result = server.save(id, speed)) {
                is Written.Done -> saved = result.value
                is Written.Refused ->
                    if (result.reason == OPERATOR_ONLY) choices = SpeedChoices.OperatorOnly
                    else failure = if (result.code == null) words(R.string.codex_speed_save_failed) else CodexSpeedRules.reason(result.code)
                Written.Offline -> failure = words(R.string.codex_speed_save_failed)
                Written.Lost -> failure = words(R.string.android_plan_unconfirmed)
            }
        } finally {
            busy = false
        }
    }

    companion object {
        /** What such a refusal says instead of a sentence. It has no code. */
        const val OPERATOR_ONLY = "operator_session_required"
    }
}
