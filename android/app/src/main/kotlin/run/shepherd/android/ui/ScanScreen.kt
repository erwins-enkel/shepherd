package run.shepherd.android.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.camera.compose.CameraXViewfinder
import androidx.camera.core.CameraInfoUnavailableException
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.InitializationException
import androidx.camera.core.Preview
import androidx.camera.core.SurfaceRequest
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.lifecycle.awaitInstance
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.awaitCancellation
import run.shepherd.android.R

private enum class Camera {
    Checking,
    Ready,
    Denied,
    Unavailable,
}

internal fun Context.mayUseCamera() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

internal fun Context.hasCamera() = packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)

/** Android's settings for this app, where a denied permission can be granted. */
internal fun Context.openAppSettings() =
    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))

/** Scans one QR code and hands over its text, whatever it says. */
@Composable
fun ScanScreen(onCode: (String) -> Unit, onCancel: () -> Unit) {
    val context = LocalContext.current
    val hasCamera = remember { context.hasCamera() }
    var camera by remember { mutableStateOf(if (hasCamera) Camera.Checking else Camera.Unavailable) }
    val permission =
        rememberLauncherForActivityResult(RequestPermission()) { granted ->
            camera = if (granted) Camera.Ready else Camera.Denied
        }
    LaunchedEffect(Unit) {
        if (camera == Camera.Checking && !context.mayUseCamera()) permission.launch(Manifest.permission.CAMERA)
    }
    // Also on the way back from the system settings.
    LifecycleResumeEffect(Unit) {
        if (camera != Camera.Unavailable && context.mayUseCamera()) camera = Camera.Ready
        onPauseOrDispose {}
    }
    BackHandler(onBack = onCancel)
    Page(stringResource(R.string.native_pairing_scan)) {
        when (camera) {
            Camera.Checking -> Unit
            Camera.Ready -> {
                Viewfinder(onCode, onUnavailable = { camera = Camera.Unavailable })
                Text(stringResource(R.string.native_pairing_scan_hint), color = Palette.Muted)
            }
            Camera.Denied -> {
                Text(stringResource(R.string.native_pairing_camera_denied))
                WideButton(stringResource(R.string.native_pairing_open_settings), onClick = context::openAppSettings)
            }
            Camera.Unavailable -> Text(stringResource(R.string.native_pairing_unavailable))
        }
        WideButton(stringResource(R.string.common_cancel), onClick = onCancel)
    }
}

@Composable
private fun Viewfinder(onCode: (String) -> Unit, onUnavailable: () -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val currentOnCode by rememberUpdatedState(onCode)
    val currentOnUnavailable by rememberUpdatedState(onUnavailable)
    var surface by remember { mutableStateOf<SurfaceRequest?>(null) }
    val label = stringResource(R.string.native_pairing_scan)

    LaunchedEffect(owner) {
        val provider =
            try {
                ProcessCameraProvider.awaitInstance(context)
            } catch (_: InitializationException) {
                currentOnUnavailable()
                return@LaunchedEffect
            }
        val worker = Executors.newSingleThreadExecutor()
        val found = AtomicBoolean()
        val main = ContextCompat.getMainExecutor(context)
        val preview = Preview.Builder().build().apply { setSurfaceProvider { surface = it } }
        val analysis = ImageAnalysis.Builder().build()
        analysis.setAnalyzer(worker) { picture ->
            val text = picture.use(::decode)
            // The first code wins; pictures already on their way are ignored.
            if (text != null && found.compareAndSet(false, true)) main.execute { currentOnCode(text) }
        }
        try {
            val selector =
                if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA
                else CameraSelector.DEFAULT_FRONT_CAMERA
            provider.bindToLifecycle(owner, selector, preview, analysis)
            awaitCancellation()
        } catch (_: IllegalArgumentException) {
            // No camera that fits.
            currentOnUnavailable()
        } catch (_: CameraInfoUnavailableException) {
            currentOnUnavailable()
        } finally {
            provider.unbind(preview, analysis)
            worker.shutdown()
        }
    }

    surface?.let {
        CameraXViewfinder(
            it,
            Modifier.fillMaxWidth().aspectRatio(1f).clipToBounds().semantics { contentDescription = label },
        )
    }
}

private fun decode(picture: ImageProxy): String? {
    val plane = picture.planes[0]
    val luma = ByteArray(plane.buffer.remaining()).also(plane.buffer::get)
    return QrDecoder.decode(luma, plane.rowStride, picture.width, picture.height)
}
