package run.shepherd.android.herd

import androidx.annotation.StringRes

/** A text the rules chose. The screen turns it into the operator's language. */
sealed interface Words {
    /** Shown as it is: a name, a number, something the server wrote. */
    data class Plain(val text: String) : Words

    data class Key(@StringRes val id: Int, val arguments: List<Words> = emptyList()) : Words
}

/** [arguments] that are not [Words] themselves are shown as they are. */
fun words(@StringRes id: Int, vararg arguments: Any): Words =
    Words.Key(id, arguments.map { it as? Words ?: Words.Plain(it.toString()) })

/** The colours of the iPhone app's badges (`SessionListStyle.badgeTint`). */
enum class Tint { Muted, Amber, Red, Green, Blue, Bright, Pending }
