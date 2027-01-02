package run.shepherd.android.ui

import android.content.res.Resources
import android.icu.text.ListFormatter
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.Words

@Composable fun text(words: Words): String = text(words, LocalResources.current)

fun text(words: Words, resources: Resources): String =
    when (words) {
        is Words.Plain -> words.text
        is Words.Joined -> words.parts.joinToString(words.separator) { text(it, resources) }
        is Words.Listing -> ListFormatter.getInstance(resources.configuration.locales[0]).format(words.parts.map { text(it, resources) })
        is Words.Key ->
            // A text without placeholders may hold a plain "%", which formatting would trip over.
            if (words.arguments.isEmpty()) resources.getString(words.id)
            else resources.getString(words.id, *words.arguments.map { text(it, resources) }.toTypedArray())
    }

fun color(tint: Tint): Color =
    when (tint) {
        Tint.Muted -> Palette.Muted
        Tint.Amber -> Palette.Amber
        Tint.Red -> Palette.RedText
        Tint.Green -> Palette.Green
        Tint.Blue -> Palette.Blue
        Tint.Bright -> Palette.Bright
        Tint.Pending -> Palette.Muted.copy(alpha = 0.25f)
    }
