package run.shepherd.android.ui

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

object QrDecoder {
    /**
     * The text of the QR code in a camera picture's brightness plane, or null when there is none.
     * Rows are [rowStride] bytes apart, which can be more than [width]. A QR code reads the same in
     * every orientation, so the picture needn't be turned upright.
     */
    fun decode(luma: ByteArray, rowStride: Int, width: Int, height: Int): String? {
        // The last row of a camera plane may end without its padding.
        val plane = if (luma.size < rowStride * height) luma.copyOf(rowStride * height) else luma
        val picture = PlanarYUVLuminanceSource(plane, rowStride, height, 0, 0, width, height, false)
        return try {
            QRCodeReader().decode(BinaryBitmap(HybridBinarizer(picture)), mapOf(DecodeHintType.TRY_HARDER to true)).text
        } catch (_: ReaderException) {
            null
        }
    }
}
