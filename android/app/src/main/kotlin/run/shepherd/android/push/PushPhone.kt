package run.shepherd.android.push

import java.util.UUID

/** Where the server sends to, and the keys only this phone can decrypt for. */
data class PushAddress(val endpoint: String, val publicKey: String, val auth: String)

/** What push needs from the phone. Every server has a registration of its own. */
interface PushPhone {
    /** Without Google services nothing can arrive. */
    val hasGoogleServices: Boolean

    /** Whether Android would show a notification. */
    val canNotify: Boolean

    /** The language the server should write in. */
    val language: String

    /** The answer comes later, through [PushRegistration.arrived] or [PushRegistration.refused]. False when [key] is no key. */
    fun register(server: UUID, key: String): Boolean

    /** What arrives for [server] from now on can't be read any more. */
    fun unregister(server: UUID)

    fun show(server: UUID, note: PushNote)

    /** [owner]: see [PushNote.owner]. */
    fun clear(owner: String, session: String)

    /** Everything [server] sent. */
    fun clear(server: UUID)
}
