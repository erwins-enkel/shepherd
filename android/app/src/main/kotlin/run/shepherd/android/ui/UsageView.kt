package run.shepherd.android.ui

import android.content.Context
import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.UsagePause
import run.shepherd.android.herd.Tint
import run.shepherd.android.usage.ServerUsage
import run.shepherd.android.usage.UsageRules
import run.shepherd.android.usage.UsageWindow

/** How much of each usage window is used. What isn't known is said to be unknown, never drawn as empty. */
@Composable
fun UsageSection(usage: ServerUsage) {
    val state by usage.state.collectAsStateWithLifecycle()
    val limits = state.limits
    val now = System.currentTimeMillis()
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Title(stringResource(R.string.android_usage_title))
        if (limits == null)
            return@Column Line(
                stringResource(if (state.problem == null && state.live) R.string.settings_loading else R.string.android_usage_unread),
                Palette.Muted,
            )
        if (!state.current) Line(stringResource(R.string.android_usage_last_known), Palette.Amber, small = true)
        if (limits.subscriptionOnly) Line(stringResource(R.string.usage_subscription_only), Palette.Muted)
        for (window in state.windows) Window(window, now)
    }
}

@Composable
private fun Window(window: UsageWindow, now: Long) =
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val agent = stringResource(window.agent.label)
        val span = stringResource(window.span.label)
        val pct = window.pct
        if (pct == null) return@Column Line(stringResource(R.string.android_usage_unknown, agent, span), Palette.Muted)
        Line(usageLine(window, now))
        LinearProgressIndicator(
            { UsageRules.fill(pct) },
            // The line above says the same.
            Modifier.fillMaxWidth().clearAndSetSemantics {},
            color = color(UsageRules.tint(pct)),
            trackColor = Palette.Line,
            drawStopIndicator = {},
        )
        if (window.isOver(now)) Line(stringResource(R.string.android_usage_over), Palette.Amber, small = true)
        else if (window.stale) Line(stringResource(R.string.android_usage_stale), Palette.Amber, small = true)
    }

/** Agent, window, share and, when it is known and ahead, the reset. */
@Composable
internal fun usageLine(window: UsageWindow, now: Long): String {
    val agent = stringResource(window.agent.label)
    val span = stringResource(window.span.label)
    val pct = window.pct?.toInt().toString()
    val reset = window.resetAt?.takeIf { it > now } ?: return stringResource(R.string.native_ios_usage_warning, agent, span, pct)
    return stringResource(R.string.native_ios_usage_warning_reset, agent, span, pct, moment(LocalContext.current, reset))
}

/** A line for each window that is more than half used, above the list. [server] when several are connected. */
@Composable
fun UsageWarnings(usage: ServerUsage, server: String?) {
    val state by usage.state.collectAsStateWithLifecycle()
    if (!state.current) return
    val now = System.currentTimeMillis()
    for (window in UsageRules.hot(state.windows, now))
        Column(Modifier.fillMaxWidth()) {
            val line = listOfNotNull(server, usageLine(window, now)).joinToString(": ")
            val full = UsageRules.tint(window.pct ?: 0.0) == Tint.Red
            Line("⚠ $line", if (full) Palette.RedText else Palette.Ink, small = true)
        }
}

/** Why the session waits, and when it goes on. */
@Composable
fun UsagePauseView(pause: UsagePause) =
    Card(Palette.Amber) {
        if (pause.reason == UsagePause.Reason.budget) {
            Title(stringResource(R.string.android_usage_pause_budget))
            return@Card Line(stringResource(R.string.android_usage_pause_budget_body), Palette.Muted, small = true)
        }
        Title(stringResource(if (pause.phase == UsagePause.Phase.requested) R.string.android_usage_pause_requested else R.string.android_usage_pause))
        val resume = pause.resumeAt
        Line(
            if (resume == null) stringResource(R.string.android_usage_pause_open)
            else stringResource(R.string.android_usage_pause_until, moment(LocalContext.current, resume)),
            Palette.Muted,
            small = true,
        )
    }

private fun moment(context: Context, time: Long): String =
    DateUtils.formatDateTime(
        context,
        time,
        DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_WEEKDAY or DateUtils.FORMAT_ABBREV_ALL,
    )
