package run.shepherd.android.push

import java.util.UUID
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import run.shepherd.android.ShepherdApp

/** Gets addresses and messages, also when the app is closed. `instance` is the server's profile. */
class PushReceiver : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        forServer(instance) {
            if (keys == null) it.refused() else it.arrived(PushAddress(endpoint.url, keys.pubKey, keys.auth))
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        // Not decrypted means not from the server.
        val note = if (message.decrypted) PushNote.of(message.content) else null
        if (note != null) forServer(instance) { it.show(note) }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = forServer(instance) { it.refused() }

    override fun onUnregistered(instance: String) = Unit

    private fun forServer(instance: String, use: (PushRegistration) -> Unit) =
        (application as ShepherdApp).withPush(UUID.fromString(instance), use)
}
