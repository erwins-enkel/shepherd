package run.shepherd.android.ui

import android.icu.text.ListFormatter
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.Words

@Composable
fun text(words: Words): String =
    when (words) {
        is Words.Plain -> words.text
        is Words.Joined -> words.parts.map { text(it) }.joinToString(words.separator)
        is Words.Listing -> {
            val parts = words.parts.map { text(it) }
            ListFormatter.getInstance(LocalConfiguration.current.locales[0]).format(parts)
        }
        is Words.Key ->
            // A text without placeholders may hold a plain "%", which formatting would trip over.
            if (words.arguments.isEmpty()) stringResource(words.id)
            else stringResource(words.id, *words.arguments.map { text(it) }.toTypedArray())
    }

fun color(tint: Tint): Color =
    when (tint) {
        Tint.Muted -> Palette.Muted
        Tint.Amber -> Palette.Amber
        Tint.Red -> Palette.Red
        Tint.Green -> Palette.Green
        Tint.Blue -> Palette.Blue
        Tint.Bright -> Palette.Bright
        Tint.Pending -> Palette.Muted.copy(alpha = 0.25f)
    }
