package run.shepherd.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class PaletteTest {
    @Test
    fun `the colours are the canonical ones of DESIGN json`() {
        val design = Json.parseToJsonElement(File(System.getProperty("shepherd.design")!!).readText())
        val canonical =
            design.jsonObject.getValue("extensions").jsonObject.getValue("colorMeta").jsonObject.mapValues { (_, meta) ->
                meta.jsonObject.getValue("canonical").jsonPrimitive.content
            }
        val palette =
            mapOf(
                "amber" to Palette.Amber,
                "green" to Palette.Green,
                "red" to Palette.Red,
                "blue" to Palette.Blue,
                "slate" to Palette.Slate,
                "bg" to Palette.Bg,
                "ink" to Palette.Ink,
            )
        assertEquals(canonical, palette.mapValues { (_, color) -> hex(color) })
    }

    @Test
    fun `the surfaces and greys are those of DESIGN md`() {
        val front = File(System.getProperty("shepherd.design")!!).resolveSibling("DESIGN.md").readText().split("---")[1]
        val colors = Regex("""^  ([a-z0-9-]+): "(#[0-9a-f]{6})"$""", RegexOption.MULTILINE).findAll(front).associate { it.groupValues[1] to it.groupValues[2] }
        val palette =
            mapOf(
                "panel" to Palette.Panel,
                "panel-2" to Palette.Panel2,
                "head" to Palette.Head,
                "inset" to Palette.Inset,
                "sel" to Palette.Sel,
                "line" to Palette.Line,
                "line-bright" to Palette.LineBright,
                "ink-bright" to Palette.Bright,
                "muted" to Palette.Muted,
                "faint" to Palette.Faint,
            )
        assertEquals(palette.mapValues { (name, _) -> colors[name] }, palette.mapValues { (_, color) -> hex(color) })
    }

    @Test
    fun `small text is readable on every ground it stands on`() {
        val grounds =
            listOf(Palette.Bg, Palette.Panel, Palette.Panel2, Palette.Head, Palette.Inset, Palette.Sel, Palette.RedWash)
        val texts = listOf(Palette.Ink, Palette.Bright, Palette.Muted, Palette.Amber, Palette.Green, Palette.Blue, Palette.RedText)
        for (text in texts) for (ground in grounds) assertTrue(contrast(text, ground) >= 4.5f, "${hex(text)} on ${hex(ground)}")
        for (ground in grounds - Palette.Sel) assertTrue(contrast(Palette.Red, ground) >= 4.5f, "red on ${hex(ground)}")
        assertTrue(contrast(Palette.Bg, Palette.Amber) >= 4.5f)
    }

    private fun contrast(a: Color, b: Color): Float {
        val (dark, light) = listOf(a.luminance(), b.luminance()).sorted()
        return (light + 0.05f) / (dark + 0.05f)
    }

    private fun hex(color: Color) = "#%06x".format(color.toArgb() and 0xFFFFFF)
}
