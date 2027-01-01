package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.server.ServerProblem

/** A scrolling page under its title. [bar] stays in view below it. */
@Composable
fun Page(title: String, bar: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit) {
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Column(
                Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp).widthIn(max = 560.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(
                    title,
                    Modifier.semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.headlineSmall,
                )
                content()
            }
            bar()
        }
    }
}

@Composable
fun WideButton(text: String, enabled: Boolean = true, color: Color = Palette.Amber, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        enabled = enabled,
        shape = MaterialTheme.shapes.small,
        colors = ButtonDefaults.outlinedButtonColors(contentColor = color),
    ) {
        Text(text)
    }
}

@Composable
fun Loading() {
    val loading = stringResource(R.string.settings_loading)
    Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        CircularProgressIndicator(Modifier.semantics { contentDescription = loading })
    }
}

/** Why nothing could be loaded. [retry] is null while a new attempt runs. */
@Composable
fun Failure(problem: ServerProblem, modifier: Modifier = Modifier, retry: (() -> Unit)?) =
    Column(modifier, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        StatusLine(messageText(message(problem)), Palette.Red)
        WideButton(stringResource(R.string.common_retry), enabled = retry != null) { retry?.invoke() }
    }

/** A status or error that TalkBack reads out when it appears. */
@Composable
fun StatusLine(text: String, color: Color) =
    Text(
        text,
        Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        color = color,
        style = MaterialTheme.typography.titleMedium,
    )
