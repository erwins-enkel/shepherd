package run.shepherd.android.herd

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.Session

/** Who started a session (`IOSSessionOrigin.swift`, `session-origin.ts`): a schedule, the auto-drain or the operator. */
enum class SessionOrigin(@StringRes val label: Int) {
    Scheduled(R.string.herd_origin_scheduled),
    Drain(R.string.herd_origin_drain),
    Manual(R.string.herd_origin_manual);

    companion object {
        /** A scheduled run stays one even when it was started like a drained one. */
        fun of(session: Session): SessionOrigin =
            when {
                !session.scheduleId.isNullOrEmpty() -> Scheduled
                session.auto -> Drain
                else -> Manual
            }

        fun counts(sessions: List<Session>): Map<SessionOrigin, Int> = sessions.groupingBy(::of).eachCount()

        /** Whether the filter is worth its row: only once there is something else than manual sessions, or while it is on. */
        fun offered(picked: SessionOrigin?, counts: Map<SessionOrigin, Int>): Boolean =
            picked != null || counts.keys.any { it != Manual }

        /** Why nothing is left. [narrowed]: something else filters too. */
        fun emptyText(origin: SessionOrigin, narrowed: Boolean): Words =
            words(if (narrowed) R.string.herd_origin_filters_empty else R.string.herd_origin_filter_empty, words(origin.label))
    }
}
