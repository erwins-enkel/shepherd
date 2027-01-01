package run.shepherd.android.herd

import androidx.annotation.StringRes

/** A text the rules chose. The screen turns it into the operator's language. */
sealed interface Words {
    /** Shown as it is: a name, a number, something the server wrote. */
    data class Plain(val text: String) : Words

    data class Key(@StringRes val id: Int, val arguments: List<Words> = emptyList()) : Words

    data class Joined(val parts: List<Words>, val separator: String) : Words

    /** "macOS and Xcode", as the operator's language lists things. */
    data class Listing(val parts: List<Words>) : Words
}

/** [arguments] that are not [Words] themselves are shown as they are. */
fun words(@StringRes id: Int, vararg arguments: Any): Words =
    Words.Key(id, arguments.map { it as? Words ?: Words.Plain(it.toString()) })

fun List<Words>.joined(separator: String): Words = singleOrNull() ?: Words.Joined(this, separator)

/** The colours of the iPhone app's badges (`SessionListStyle.badgeTint`). */
enum class Tint { Muted, Amber, Red, Green, Blue, Bright, Pending }
