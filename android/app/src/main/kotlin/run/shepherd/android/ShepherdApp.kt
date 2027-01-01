package run.shepherd.android

import android.app.Application
import android.os.Build
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import run.shepherd.android.chat.ChatFiles
import run.shepherd.android.chat.SavedChats
import run.shepherd.android.dictation.AndroidMicrophone
import run.shepherd.android.dictation.AndroidSpeech
import run.shepherd.android.dictation.SavedVoiceChoices
import run.shepherd.android.dictation.VoicePhone
import run.shepherd.android.push.AndroidPushPhone
import run.shepherd.android.push.PushRegistration
import run.shepherd.android.push.PushStore
import run.shepherd.android.push.SavedPush
import run.shepherd.android.server.AppPhase
import run.shepherd.android.server.EncryptedCredentialStore
import run.shepherd.android.server.KeystoreKey
import run.shepherd.android.server.ProfileStore
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignIn
import run.shepherd.android.task.SavedDrafts
import run.shepherd.android.updates.AppUpdate
import run.shepherd.android.updates.PlayStore

class ShepherdApp : Application() {
    lateinit var servers: Servers
        private set

    lateinit var pushes: PushStore
        private set

    lateinit var appUpdate: AppUpdate
        private set

    val quickActions = QuickActions()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    // One after the other, so a newer notification isn't replaced by an older one.
    private val messages = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    override fun onCreate() {
        super.onCreate()
        val userAgent = userAgent(packageManager.getPackageInfo(packageName, 0).versionName, Build.MODEL, Build.VERSION.RELEASE)
        val http =
            OkHttpClient.Builder()
                .callTimeout(10, TimeUnit.SECONDS)
                .addInterceptor { it.proceed(it.request().newBuilder().header("User-Agent", userAgent).build()) }
                .build()
        val phase = appPhase()
        val hints = getSharedPreferences("app-update", MODE_PRIVATE)
        appUpdate =
            AppUpdate(
                PlayStore(this),
                dismissed = hints.getInt("dismissed", 0).takeIf { it > 0 },
                saveDismissed = { hints.edit().putInt("dismissed", it).apply() },
                now = System::currentTimeMillis,
            )
        appUpdate.follow(phase.map { it != AppPhase.Background }, scope)
        pushes = SavedPush(getSharedPreferences("push", MODE_PRIVATE))
        // Never part of a backup; see also the rules in res/xml.
        val dir = File(noBackupFilesDir, "servers")
        servers =
            Servers(
                profiles = ProfileStore(File(dir, "profiles.json")),
                credentials = EncryptedCredentialStore(dir, KeystoreKey::get),
                chats = SavedChats(getSharedPreferences("chats", MODE_PRIVATE), ChatFiles(File(noBackupFilesDir, "chat-attachments"))),
                drafts = SavedDrafts(getSharedPreferences("drafts", MODE_PRIVATE), File(noBackupFilesDir, "attachments")),
                phone = AndroidPushPhone(this),
                pushes = pushes,
                voice =
                    VoicePhone(
                        AndroidMicrophone(this),
                        AndroidSpeech(this),
                        SavedVoiceChoices(getSharedPreferences("voice", MODE_PRIVATE)) {
                            if (resources.configuration.locales[0].language == "de") "de-DE" else "en-US"
                        },
                    ),
                signIn = SignIn(http, deviceName()),
                http = http,
                scope = scope,
                io = Dispatchers.IO,
                phase = phase,
            )
    }

    /** Hands something from Google to the registration with [server]; dropped when signed out there. */
    fun withPush(server: UUID, use: (PushRegistration) -> Unit) {
        messages.launch { servers.signedIn(server)?.let { use(it.push) } }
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

/** How the server tells this app from a browser (`ANDROID_APP_UA` in src/server.ts). A header takes plain ASCII only. */
internal fun userAgent(version: String?, model: String, android: String): String =
    "ShepherdAndroid/${version ?: "0"} ($model; Android $android)".filter { it in ' '..'~' }
