package run.shepherd.android.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.TakePicture
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import java.io.File
import run.shepherd.android.R
import run.shepherd.android.task.AttachmentRow
import run.shepherd.android.task.Attachments
import run.shepherd.android.task.CameraPhoto
import run.shepherd.android.task.ContentFile
import run.shepherd.android.task.PickedFile
import run.shepherd.android.task.UploadState

/** Open Android's own pickers. */
class FilePickers(val photos: () -> Unit, val files: () -> Unit)

@Composable
fun rememberFilePickers(onPicked: (List<PickedFile>) -> Unit): FilePickers {
    val content = LocalContext.current.contentResolver
    val media =
        rememberLauncherForActivityResult(PickMultipleVisualMedia(Attachments.MAX_FILES)) { picked ->
            onPicked(picked.map { ContentFile(content, it) })
        }
    val documents =
        rememberLauncherForActivityResult(OpenMultipleDocuments()) { picked ->
            onPicked(picked.map { ContentFile(content, it) })
        }
    return FilePickers(
        photos = { media.launch(PickVisualMediaRequest(PickVisualMedia.ImageAndVideo)) },
        files = { documents.launch(arrayOf("*/*")) },
    )
}

private enum class CameraProblem {
    Denied,
    NoApp,
}

/** Takes one photo with the camera app. What is in the way is shown in a dialog. */
@Composable
private fun rememberCamera(onPicked: (List<PickedFile>) -> Unit): () -> Unit {
    val context = LocalContext.current
    // Saved: the phone may be turned, or the app may end, while the camera is open.
    var pending by rememberSaveable { mutableStateOf<String?>(null) }
    var problem by rememberSaveable { mutableStateOf<CameraProblem?>(null) }
    val camera =
        rememberLauncherForActivityResult(TakePicture()) { taken ->
            val file = pending?.let(::File) ?: return@rememberLauncherForActivityResult
            pending = null
            if (taken) onPicked(listOf(CameraPhoto(file))) else file.delete()
        }
    val take = {
        val file = CameraPhoto.newFile(context.cacheDir, System.currentTimeMillis())
        pending = file.path
        try {
            camera.launch(FileProvider.getUriForFile(context, "${context.packageName}.files", file))
        } catch (_: ActivityNotFoundException) {
            pending = null
            problem = CameraProblem.NoApp
        }
    }
    val permission =
        rememberLauncherForActivityResult(RequestPermission()) { granted ->
            if (granted) take() else problem = CameraProblem.Denied
        }
    problem?.let { CameraDialog(it) { problem = null } }
    // The camera app can't be opened without it, because this app declares it for scanning.
    return { if (context.mayUseCamera()) take() else permission.launch(Manifest.permission.CAMERA) }
}

@Composable
private fun CameraDialog(problem: CameraProblem, onClose: () -> Unit) {
    val context = LocalContext.current
    val denied = problem == CameraProblem.Denied
    AlertDialog(
        onDismissRequest = onClose,
        text = { Text(stringResource(if (denied) R.string.android_chat_camera_denied else R.string.android_chat_camera_missing)) },
        confirmButton = {
            if (denied)
                TextButton({
                    onClose()
                    context.openAppSettings()
                }) {
                    Text(stringResource(R.string.native_pairing_open_settings))
                }
        },
        dismissButton = { TextButton(onClose) { Text(stringResource(R.string.common_close)) } },
    )
}

/** Attaches photos, videos, a new photo, files, or the image in the clipboard if there is one. */
@Composable
fun AttachMenu(enabled: Boolean, onPicked: (List<PickedFile>) -> Unit) {
    val context = LocalContext.current
    val clipboard = remember(context) { context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager }
    val pick = rememberFilePickers(onPicked)
    val takePhoto = rememberCamera(onPicked)
    val hasCamera = remember(context) { context.hasCamera() }
    var open by remember { mutableStateOf(false) }
    var image by remember { mutableStateOf(false) }
    val label = stringResource(R.string.newtask_attach_aria)
    Box {
        TextButton(
            {
                // Only what kind of thing it is. Android tells the operator when an app reads the clipboard itself.
                image = clipboard.primaryClipDescription?.hasMimeType("image/*") == true
                open = true
            },
            Modifier.heightIn(min = 56.dp),
            enabled = enabled,
        ) {
            Text("+", Modifier.semantics { contentDescription = label })
        }
        DropdownMenu(open, { open = false }, containerColor = Palette.Panel2) {
            @Composable
            fun item(text: Int, enabled: Boolean = true, action: () -> Unit) =
                DropdownMenuItem(
                    { Text(stringResource(text)) },
                    {
                        open = false
                        action()
                    },
                    enabled = enabled,
                )
            item(R.string.native_compose_photos, action = pick.photos)
            item(R.string.native_ios_attachment_camera, hasCamera, takePhoto)
            item(R.string.native_compose_files, action = pick.files)
            if (image)
                item(R.string.keymap_paste_image) {
                    val clip = clipboard.primaryClip
                    val addresses = List(clip?.itemCount ?: 0) { clip?.getItemAt(it)?.uri }.filterNotNull()
                    onPicked(addresses.map { ContentFile(context.contentResolver, it) })
                }
        }
    }
}

@Composable
fun FileRow(row: AttachmentRow, editable: Boolean, onRetry: () -> Unit, onRemove: () -> Unit) {
    val state = row.state
    val preparing = stringResource(R.string.native_compose_upload_preparing)
    val name = row.file.name.ifEmpty { if (state == UploadState.Copying) preparing else "–" }
    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (state == UploadState.Uploaded) "✓ $name" else name,
                Modifier.weight(1f),
                color = Palette.Ink,
                maxLines = 1,
                overflow = TextOverflow.MiddleEllipsis,
            )
            if (row.canRetry) TextButton(onRetry, enabled = editable) { Text(stringResource(R.string.common_retry)) }
            val remove = stringResource(R.string.native_ios_attachment_remove, name)
            TextButton(onRemove, enabled = editable) { Text("✕", Modifier.semantics { contentDescription = remove }) }
        }
        when (state) {
            UploadState.Uploading -> {
                val size = row.file.size
                LinearProgressIndicator({ if (size == 0L) 0f else row.sent.toFloat() / size }, Modifier.fillMaxWidth())
            }
            is UploadState.Failed -> StatusLine(problemText(state.problem, name), Palette.Red)
            else -> Unit
        }
    }
}
