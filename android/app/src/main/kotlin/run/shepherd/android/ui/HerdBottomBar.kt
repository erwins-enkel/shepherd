package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import run.shepherd.android.R
import run.shepherd.android.herd.HerdLens

/** The tabs of the home screen. [readyPrs]: how many pull requests Next has to merge. */
@Composable
fun HerdBottomBar(lens: HerdLens, readyPrs: Int, onLens: (HerdLens) -> Unit, onRepos: () -> Unit, onMenu: () -> Unit) =
    Column(Modifier.fillMaxWidth().background(Palette.Panel)) {
        HorizontalDivider(color = Palette.Line)
        Row(
            Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).height(IntrinsicSize.Min).selectableGroup()
        ) {
            val count = readyPrs.takeIf { it > 0 }
            val ready = count?.let { stringResource(R.string.upnext_pr_ready_badge, it.toString()) }
            val next = stringResource(HerdLens.Next.label)
            Tab(next, lens == HerdLens.Next, listOfNotNull(next, ready).joinToString(), count) { onLens(HerdLens.Next) }
            Tab(stringResource(R.string.topbar_herd_label), lens == HerdLens.All) { onLens(HerdLens.All) }
            Opener(stringResource(R.string.repos_sheet_title), chosen = false, onRepos)
            // The views it leads to have no tab of their own.
            Opener(stringResource(R.string.topbar_menu_label), chosen = lens != HerdLens.Next && lens != HerdLens.All, onMenu)
        }
    }

private val Height = 56.dp

internal fun Modifier.edge(chosen: Boolean) =
    background(if (chosen) Palette.Bg else Palette.Panel).drawBehind {
        if (chosen) drawRect(Palette.Amber, size = Size(size.width, 2.dp.toPx()))
    }

@Composable
private fun RowScope.Tab(text: String, chosen: Boolean, description: String = text, count: Int? = null, onClick: () -> Unit) =
    Row(
        Modifier.weight(1f)
            .fillMaxHeight()
            .heightIn(min = Height)
            .edge(chosen)
            .selectable(chosen, role = Role.Tab, onClick = onClick)
            .semantics(mergeDescendants = true) {},
        Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
        Alignment.CenterVertically,
    ) {
        Name(text, chosen, Modifier.weight(1f, fill = false).semantics { contentDescription = description })
        if (count != null) Text("$count", Modifier.clearAndSetSemantics {}, color = Palette.Muted, style = Readout)
    }

@Composable
private fun RowScope.Opener(text: String, chosen: Boolean, onClick: () -> Unit) =
    Box(
        Modifier.weight(1f).fillMaxHeight().heightIn(min = Height).edge(chosen).clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Name(text, chosen)
    }

/** On one line also in a large font: a quarter of the width is all there is. */
@Composable
private fun Name(text: String, chosen: Boolean, modifier: Modifier = Modifier) =
    Text(
        text,
        modifier.padding(horizontal = 4.dp),
        color = if (chosen) Palette.Amber else Palette.Ink,
        autoSize = TextAutoSize.StepBased(minFontSize = 7.sp, maxFontSize = 13.sp, stepSize = 0.5.sp),
        maxLines = 1,
    )

/** What is always at hand above the bar: everything by name, and a new task. */
@Composable
fun HerdActions(onSearch: () -> Unit, onNew: () -> Unit, modifier: Modifier = Modifier) =
    Row(modifier, Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        val search = stringResource(R.string.commandbar_title)
        Box(
            Modifier.size(48.dp)
                .background(Palette.Panel, MaterialTheme.shapes.small)
                .border(1.dp, Palette.LineBright, MaterialTheme.shapes.small)
                .clickable(role = Role.Button, onClick = onSearch)
                .semantics { contentDescription = search },
            contentAlignment = Alignment.Center,
        ) {
            Icon(painterResource(R.drawable.ic_search), null, tint = Palette.Bright)
        }
        val new = stringResource(R.string.newtask_title)
        Row(
            Modifier.heightIn(min = 48.dp)
                .background(Palette.Amber, MaterialTheme.shapes.small)
                .clickable(role = Role.Button, onClick = onNew)
                .semantics(mergeDescendants = true) {}
                .padding(horizontal = 20.dp),
            Arrangement.spacedBy(8.dp),
            Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ic_add), null, Modifier.size(18.dp), tint = Palette.Bg)
            Text(
                stringResource(R.string.actionbar_new_task_short).uppercase(),
                Modifier.semantics { contentDescription = new },
                color = Palette.Bg,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 1.3.sp,
            )
        }
    }
