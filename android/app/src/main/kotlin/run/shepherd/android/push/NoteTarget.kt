package run.shepherd.android.push

import android.content.Intent
import java.util.UUID

/** Where a tapped notification leads. Without a [session] it only opens the app. */
data class NoteTarget(val server: UUID, val session: String?, val instance: String? = null) {
    fun intent(base: Intent): Intent =
        base
            .setAction(ACTION)
            .putExtra(SERVER, server.toString())
            .putExtra(SESSION, session)
            .putExtra(INSTANCE, instance)
            // Extras don't tell two intents apart; without this, all notifications would open the same session.
            .setIdentifier("$server/${instance.orEmpty()}/${session.orEmpty()}")

    companion object {
        private const val ACTION = "run.shepherd.android.OPEN_NOTIFICATION"
        private const val SERVER = "server"
        private const val SESSION = "session"
        private const val INSTANCE = "instance"

        fun of(intent: Intent): NoteTarget? {
            if (intent.action != ACTION) return null
            val server =
                try {
                    UUID.fromString(intent.getStringExtra(SERVER) ?: return null)
                } catch (_: IllegalArgumentException) {
                    return null
                }
            return NoteTarget(server, intent.getStringExtra(SESSION), intent.getStringExtra(INSTANCE))
        }
    }
}
