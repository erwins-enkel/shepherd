package run.shepherd.android

import android.app.Application
import android.os.Build
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import okhttp3.OkHttpClient
import run.shepherd.android.chat.SavedChats
import run.shepherd.android.server.AppPhase
import run.shepherd.android.server.EncryptedCredentialStore
import run.shepherd.android.server.KeystoreKey
import run.shepherd.android.server.ProfileStore
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignIn
import run.shepherd.android.task.SavedDrafts

class ShepherdApp : Application() {
    lateinit var servers: Servers
        private set

    override fun onCreate() {
        super.onCreate()
        val http = OkHttpClient.Builder().callTimeout(10, TimeUnit.SECONDS).build()
        // Never part of a backup; see also the rules in res/xml.
        val dir = File(noBackupFilesDir, "servers")
        servers =
            Servers(
                profiles = ProfileStore(File(dir, "profiles.json")),
                credentials = EncryptedCredentialStore(dir, KeystoreKey::get),
                chats = SavedChats(getSharedPreferences("chats", MODE_PRIVATE)),
                drafts = SavedDrafts(getSharedPreferences("drafts", MODE_PRIVATE), File(noBackupFilesDir, "attachments")),
                signIn = SignIn(http, deviceName()),
                http = http,
                scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
                io = Dispatchers.IO,
                phase = appPhase(),
            )
    }

    private fun appPhase(): StateFlow<AppPhase> {
        val phase = MutableStateFlow(AppPhase.Background)
        ProcessLifecycleOwner.get()
            .lifecycle
            .addObserver(
                LifecycleEventObserver { owner, _ ->
                    val state = owner.lifecycle.currentState
                    phase.value =
                        when {
                            state.isAtLeast(Lifecycle.State.RESUMED) -> AppPhase.Active
                            state.isAtLeast(Lifecycle.State.STARTED) -> AppPhase.Visible
                            else -> AppPhase.Background
                        }
                }
            )
        return phase
    }

    /** The name the operator gave the phone, so its token can be told apart in the web app. */
    private fun deviceName(): String =
        Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)?.trim()?.ifEmpty { null } ?: Build.MODEL
}
