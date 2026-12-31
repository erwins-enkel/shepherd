package run.shepherd.android

import android.app.Application
import android.os.Build
import android.provider.Settings
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import okhttp3.OkHttpClient
import run.shepherd.android.server.EncryptedCredentialStore
import run.shepherd.android.server.KeystoreKey
import run.shepherd.android.server.ProfileStore
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignIn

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
                signIn = SignIn(http, deviceName()),
                http = http,
                scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
                io = Dispatchers.IO,
            )
    }

    /** The name the operator gave the phone, so its token can be told apart in the web app. */
    private fun deviceName(): String =
        Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)?.trim()?.ifEmpty { null } ?: Build.MODEL
}
