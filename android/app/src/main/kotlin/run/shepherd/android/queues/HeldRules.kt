package run.shepherd.android.queues

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.HeldReason

/** The tasks the server holds back (`HeldQueueState.swift`). */
object HeldRules {
    @StringRes
    fun reason(reason: HeldReason?): Int =
        when (reason) {
            HeldReason.usage -> R.string.native_held_reason_usage
            HeldReason.capacity -> R.string.native_held_reason_capacity
            HeldReason.after -> R.string.native_held_reason_after
            HeldReason.memory -> R.string.native_held_reason_memory
            HeldReason.queued -> R.string.native_held_reason_queued
            HeldReason.unknown_default_open_api,
            null -> R.string.native_held_reason_unknown
        }
}
