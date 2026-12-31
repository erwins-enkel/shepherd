package run.shepherd.android.ui

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class QrDecoderTest {
    private val text = "shepherd://pair?server=https%3A%2F%2Fshepherd.example.ts.net&code=shpp_${"a1-_".repeat(11).take(43)}"
    private val width = 640
    private val height = 480

    /** A camera plane with the code in its middle and [padding] bytes after each row. */
    private fun plane(padding: Int = 0, turned: Boolean = false): ByteArray {
        val code = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 300, 300)
        val stride = width + padding
        return ByteArray(stride * height) { i ->
            val x = i % stride - 170
            val y = i / stride - 90
            val dark = x in 0..299 && y in 0..299 && if (turned) code[y, 299 - x] else code[x, y]
            if (dark) 20 else 200.toByte()
        }
    }

    @Test fun `a code is read`() = assertEquals(text, QrDecoder.decode(plane(), width, width, height))

    @Test fun `a turned code is read`() = assertEquals(text, QrDecoder.decode(plane(turned = true), width, width, height))

    @Test
    fun `padded rows are read, also when the last one is short`() {
        val plane = plane(padding = 32)
        assertEquals(text, QrDecoder.decode(plane, width + 32, width, height))
        assertEquals(text, QrDecoder.decode(plane.copyOf(plane.size - 32), width + 32, width, height))
    }

    @Test fun `a picture without a code is no error`() = assertNull(QrDecoder.decode(ByteArray(width * height), width, width, height))
}
