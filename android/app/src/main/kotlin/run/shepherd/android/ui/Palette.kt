package run.shepherd.android.ui

import androidx.compose.ui.graphics.Color

/** Shepherd's dark colours, as `DESIGN.md` and `DESIGN.json` list them (PaletteTest pins them). */
object Palette {
    val Bg = Color(0xFF0A0D0C)
    val Panel = Color(0xFF0F1413)
    val Panel2 = Color(0xFF0C100F)
    val Head = Color(0xFF0A0F0D)
    val Inset = Color(0xFF070A09)
    val Sel = Color(0xFF18211E)
    val Line = Color(0xFF1B2422)
    val LineBright = Color(0xFF2C3835)
    val Ink = Color(0xFFC4D0CB)
    val Bright = Color(0xFFEEF4F0)
    val Muted = Color(0xFF7C8C86)

    /** For marks without words: as text it is too dark to read. */
    val Faint = Color(0xFF4A5752)
    val Amber = Color(0xFFE8A13A)
    val Red = Color(0xFFE5484D)
    val Green = Color(0xFF5AD19A)
    val Blue = Color(0xFF4A90D9)
    val Slate = Color(0xFF566460)

    /** [Red] for small text, readable on [Sel] and [RedWash] too. */
    val RedText = Color(0xFFF0686C)

    /** Behind a session that asks the operator something, and the lines on it. */
    val RedWash = Color(0xFF1A1011)
    val RedLine = Color(0xFF5A3436)
}
