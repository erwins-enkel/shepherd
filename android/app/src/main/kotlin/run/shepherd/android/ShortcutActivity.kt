package run.shepherd.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Where the app icon's menu leads. It shows nothing and brings the app forward as it is: started directly,
 * [MainActivity] would lose what is open, because Android clears the task a static shortcut starts in.
 */
class ShortcutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        (application as ShepherdApp).quickActions.receive(intent.action)
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        finish()
    }
}
