package run.shepherd.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.text.format.DateUtils
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.SessionArtifact
import run.shepherd.android.merge.ArtifactRules

/** What the session published, newest first (`IOSArtifactCard.swift`). Shown while there is no merge card. */
@Composable
fun ArtifactCard(artifacts: List<SessionArtifact>, canHide: Boolean, onHide: () -> Unit, onShow: (call: String?) -> Unit) {
    val newest = artifacts.first()
    val browse = rememberLinkOpener()
    var menu by rememberSaveable { mutableStateOf(false) }
    val more = stringResource(R.string.artifactrow_more_aria)
    Row(
        Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
            .fillMaxWidth()
            .border(1.dp, Palette.Line, MaterialTheme.shapes.small)
            .background(Palette.Panel, MaterialTheme.shapes.small),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val open = stringResource(R.string.native_ios_artifact_open)
        Column(
            Modifier.weight(1f)
                .clickable(onClickLabel = open, role = Role.Button) { browse(newest.url) }
                .heightIn(min = 48.dp)
                .padding(horizontal = 12.dp, vertical = 8.dp)
        ) {
            Line(stringResource(R.string.artifactrow_label), Palette.Blue, small = true)
            Text(newest.title, color = Palette.Bright, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Line(text(ArtifactRules.cardFacts(newest, artifacts.size, age(newest.updatedAt))), Palette.Muted, small = true)
        }
        Box {
            TextButton({ menu = true }) {
                Text("⋯", Modifier.semantics { contentDescription = more }, style = MaterialTheme.typography.titleLarge)
            }
            DropdownMenu(menu, { menu = false }, containerColor = Palette.Panel2) {
                ArtifactItems(artifacts, canHide, onHide, onShow) { menu = false }
            }
        }
    }
}

/** What can be done with [artifacts], as entries of a menu. [onShow] goes to the call that published one, [onPick] closes the menu. */
@Composable
fun ArtifactItems(
    artifacts: List<SessionArtifact>,
    canHide: Boolean,
    onHide: () -> Unit,
    onShow: (call: String?) -> Unit,
    onPick: () -> Unit,
) {
    val context = LocalContext.current
    val browse = rememberLinkOpener()
    val newest = artifacts.first()
    val copied = stringResource(R.string.artifactrow_copied)

    @Composable
    fun Item(text: String, detail: String? = null, enabled: Boolean = true, onClick: () -> Unit) =
        DropdownMenuItem(
            text = {
                Column {
                    Text(text, color = if (enabled) Palette.Ink else Palette.Faint, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    detail?.let { Line(it, Palette.Muted, small = true) }
                }
            },
            onClick = {
                onPick()
                onClick()
            },
            enabled = enabled,
        )

    @Composable
    fun Open(artifact: SessionArtifact) =
        Item("${artifact.title} ↗", text(ArtifactRules.facts(artifact, age(artifact.updatedAt)))) { browse(artifact.url) }

    Open(newest)
    Item(stringResource(R.string.native_ios_artifact_share)) { share(context, newest) }
    Item(stringResource(R.string.artifactrow_copy)) { copy(context, newest, copied) }
    Item(stringResource(R.string.artifactrow_show_in_chat)) { onShow(newest.toolUseId) }
    Item(stringResource(R.string.artifactrow_hide), enabled = canHide, onClick = onHide)
    if (artifacts.size > 1) {
        Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
            Line(stringResource(R.string.native_ios_artifact_earlier), Palette.Muted, small = true)
        }
        for (artifact in artifacts.drop(1)) Open(artifact)
    }
}

/** As "5 min. ago". */
fun age(time: Long): String {
    val now = System.currentTimeMillis()
    return DateUtils.getRelativeTimeSpanString(
            // The server's clock may be ahead.
            time.coerceAtMost(now),
            now,
            DateUtils.MINUTE_IN_MILLIS,
            DateUtils.FORMAT_ABBREV_RELATIVE,
        )
        .toString()
}

private fun share(context: Context, artifact: SessionArtifact) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, artifact.url)
    context.startActivity(Intent.createChooser(send, artifact.title))
}

private fun copy(context: Context, artifact: SessionArtifact, copied: String) {
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(artifact.title, artifact.url))
    // Newer versions of Android say so themselves.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
}
