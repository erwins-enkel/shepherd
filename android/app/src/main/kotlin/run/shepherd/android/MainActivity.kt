package run.shepherd.android

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.provider.Settings
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.CompositionLocalProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import kotlinx.coroutines.launch
import run.shepherd.android.commands.CommandPins
import run.shepherd.android.push.NoteTarget
import run.shepherd.android.ui.ConnectViewModel
import run.shepherd.android.ui.HerdViewModel
import run.shepherd.android.ui.LocalMotionRest
import run.shepherd.android.ui.MotionRest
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
    private val quickActions by lazy { (application as ShepherdApp).quickActions }

    private val motion = MotionRest()

    /** Null while the command bar can't open. */
    private var openCommandBar: (() -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val darkBars = SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = darkBars, navigationBarStyle = darkBars)
        // Recreating the activity or reopening it from recents delivers an old link again.
        val replayed = savedInstanceState != null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (!replayed) openLink(intent)
        val pins = CommandPins(getSharedPreferences("command-bar", MODE_PRIVATE))
        readMotionScale()
        lifecycleScope.launch { repeatOnLifecycle(Lifecycle.State.RESUMED) { motion.watch() } }
        setContent {
            ShepherdTheme {
                CompositionLocalProvider(LocalMotionRest provides motion) {
                    RootScreen(servers, (application as ShepherdApp).pushes, (application as ShepherdApp).appUpdate, noteTarget, connect, herd, settings, quickActions, pins) { openCommandBar = it }
                }
            }
        }
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        motion.wake()
    }

    /** The app gets it when it comes to the front, and back from a sheet or dialog that closes. */
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) return
        readMotionScale()
        motion.wake()
    }

    private fun readMotionScale() {
        motion.scale = Settings.Global.getFloat(contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) quickActions.reset()
    }

    /** Ctrl+K, as in the web app. A sheet or dialog has a window of its own, so it doesn't come through there. */
    override fun onKeyShortcut(keyCode: Int, event: KeyEvent): Boolean {
        val open = openCommandBar
        if (keyCode != KeyEvent.KEYCODE_K || !event.hasModifiers(KeyEvent.META_CTRL_ON) || open == null) return super.onKeyShortcut(keyCode, event)
        open()
        return true
    }

    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val commandBar = KeyboardShortcutInfo(getString(R.string.commandbar_title), KeyEvent.KEYCODE_K, KeyEvent.META_CTRL_ON)
        data += KeyboardShortcutGroup(getString(R.string.login_title), listOf(commandBar))
    }

    /** A tapped notification, or a pairing link from the system camera. Its code is not kept in the activity's intent. */
    private fun openLink(intent: Intent) {
        val link = intent.dataString
        setIntent(Intent())
        NoteTarget.of(intent)?.let { noteTarget.target.value = it }
        if (intent.action == Intent.ACTION_VIEW && link != null) connect.openLink(link)
    }
}
