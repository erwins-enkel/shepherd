package run.shepherd.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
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

    private fun hex(color: Color) = "#%06x".format(color.toArgb() and 0xFFFFFF)
}
