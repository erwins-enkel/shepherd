package run.shepherd.android

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import run.shepherd.android.push.NoteTarget
import run.shepherd.android.ui.ConnectViewModel
import run.shepherd.android.ui.HerdViewModel
import run.shepherd.android.ui.NoteTargetViewModel
import run.shepherd.android.ui.RootScreen
import run.shepherd.android.ui.SavedHerdLayouts
import run.shepherd.android.ui.SettingsViewModel
import run.shepherd.android.ui.ShepherdTheme

class MainActivity : ComponentActivity() {
    private val servers by lazy { (application as ShepherdApp).servers }
    private val connect by viewModels<ConnectViewModel> { viewModelFactory { initializer { ConnectViewModel(servers) } } }
    private val herd by
        viewModels<HerdViewModel> {
            viewModelFactory {
                initializer { HerdViewModel(servers, SavedHerdLayouts(getSharedPreferences("herd", MODE_PRIVATE))) }
            }
        }
    private val noteTarget by viewModels<NoteTargetViewModel>()
    private val settings by viewModels<SettingsViewModel> { viewModelFactory { initializer { SettingsViewModel(servers) } } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val darkBars = SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = darkBars, navigationBarStyle = darkBars)
        // Recreating the activity or reopening it from recents delivers an old link again.
        val replayed = savedInstanceState != null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (!replayed) openLink(intent)
        setContent { ShepherdTheme { RootScreen(servers, (application as ShepherdApp).pushes, noteTarget, connect, herd, settings) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    /** A tapped notification, or a pairing link from the system camera. Its code is not kept in the activity's intent. */
    private fun openLink(intent: Intent) {
        val link = intent.dataString
        setIntent(Intent())
        NoteTarget.of(intent)?.let { noteTarget.target.value = it }
        if (intent.action == Intent.ACTION_VIEW && link != null) connect.openLink(link)
    }
}
