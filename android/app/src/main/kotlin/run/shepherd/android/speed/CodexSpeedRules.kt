package run.shepherd.android.speed

import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedLaunch
import run.shepherd.android.api.models.CodexSpeedObservation
import run.shepherd.android.api.models.CodexSpeedOptions
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** What is said about a Codex session's speed (`CodexSpeedCopy.swift`). */
object CodexSpeedRules {
    const val SANDBOXED = "sandboxed"

    fun isShown(session: Session): Boolean = session.agentProvider == AgentProvider.codex && session.codexSpeed != null

    /** Why a speed can't be had. */
    fun reason(reason: String?): Words =
        words(
            when (reason) {
                "version" -> R.string.codex_speed_unavailable_version
                "login" -> R.string.codex_speed_unavailable_login
                "disabled" -> R.string.codex_speed_unavailable_policy
                SANDBOXED -> R.string.codex_speed_sandboxed
                "model" -> R.string.codex_speed_unavailable_model
                else -> R.string.codex_speed_unavailable_unknown
            }
        )

    /** The speed Codex itself reported. */
    fun observed(tier: String?): Words =
        when (tier) {
            "priority",
            "fast" -> words(R.string.codex_speed_fast)
            "default" -> words(R.string.codex_speed_standard)
            "ultrafast" -> words(R.string.codex_speed_ultrafast)
            null,
            "" -> words(R.string.codex_speed_unknown)
            else -> Words.Plain(tier)
        }

    fun choice(speed: CodexSpeed?): Words =
        words(
            when (speed) {
                CodexSpeed.fast -> R.string.codex_speed_fast
                CodexSpeed.standard -> R.string.codex_speed_standard
                CodexSpeed.unknown_default_open_api -> R.string.codex_speed_unknown
                CodexSpeed.codex,
                null -> R.string.codex_speed_inherit
            }
        )

    /** The newest observation, unless it is about an earlier process. [live] wins a tie. */
    fun observation(launch: CodexSpeedLaunch?, stored: CodexSpeedObservation?, live: CodexSpeedObservation? = null): CodexSpeedObservation? {
        if (launch == null) return null
        val latest = if (live != null && live.at >= (stored?.at ?: 0.0)) live else stored
        return latest?.takeIf { it.at >= launch.startedAt }
    }

    fun summary(session: Session, live: CodexSpeedObservation?): Words =
        words(R.string.codex_speed_effective, observed(observation(session.codexSpeedLaunch, session.codexSpeedObserved, live)?.tier))

    /** What is still to come of the saved [value], or why it didn't. */
    fun notes(session: Session, value: CodexSpeed, options: CodexSpeedOptions?): List<Words> {
        val sandboxed = options?.fastUnavailable == SANDBOXED
        val refused = value == CodexSpeed.standard && (session.codexStandardBlocked == true || options?.standardAvailable == false)
        val launched = session.codexSpeedLaunch
        return listOfNotNull(
            when {
                sandboxed -> null
                refused -> words(R.string.codex_speed_standard_refused)
                (launched?.applied ?: CodexSpeed.codex) == value -> null
                session.status == SessionStatus.archived -> words(R.string.codex_speed_pending_archived)
                else -> words(R.string.codex_speed_pending)
            },
            launched?.reason?.takeIf { value == CodexSpeed.fast }?.let { words(R.string.codex_speed_fallback, reason(it)) },
        )
    }
}
