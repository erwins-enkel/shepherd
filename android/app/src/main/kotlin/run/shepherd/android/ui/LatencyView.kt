package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlin.math.roundToInt
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.latency.LatencyReport.Verdict
import run.shepherd.android.latency.ServerLatency

/** How quickly the server answers, and whether the way there or the server takes the time. */
@Composable
fun LatencySection(latency: ServerLatency) {
    val owner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(latency, owner) { owner.repeatOnLifecycle(Lifecycle.State.STARTED) { latency.watch() } }
    val report = latency.report
    val known = report.verdict != Verdict.Measuring
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Title(stringResource(R.string.native_ios_latency_title))
        val (verdict, explanation) = words(report.verdict)
        val color = if (!known) Palette.Muted else if (report.verdict == Verdict.Ok) Palette.Green else Palette.Amber
        Line(stringResource(if (!known && !latency.probing) R.string.android_unknown else verdict), color)
        if (known && report.verdict != Verdict.Ok) Line(stringResource(explanation), Palette.Muted, small = true)
        for ((label, value) in
            listOf(
                R.string.native_ios_latency_round_trip to report.totalMedianMs,
                R.string.native_ios_latency_network to report.networkMedianMs,
                R.string.native_ios_latency_server to report.serverMedianMs,
            ))
            Line("${stringResource(label)}: ${value?.let { "${it.roundToInt()} ms" } ?: "—"}", small = true)
        if (known && report.serverMedianMs == null) Line(stringResource(R.string.native_ios_latency_no_server_timing), Palette.Muted, small = true)
        WideButton(stringResource(R.string.native_ios_latency_measure_again), !latency.probing, Palette.Muted) { scope.launch { latency.measure() } }
    }
}

private fun words(verdict: Verdict): Pair<Int, Int> =
    when (verdict) {
        Verdict.Measuring -> R.string.native_ios_latency_measuring to R.string.native_ios_latency_measuring_explanation
        Verdict.Ok -> R.string.native_ios_latency_ok to R.string.native_ios_latency_ok_explanation
        Verdict.NetworkSlow -> R.string.native_ios_latency_network_slow to R.string.native_ios_latency_network_slow_explanation
        Verdict.ServerSlow -> R.string.native_ios_latency_server_slow to R.string.native_ios_latency_server_slow_explanation
        Verdict.ServerStalled -> R.string.native_ios_latency_server_stalled to R.string.native_ios_latency_server_stalled_explanation
        Verdict.SlowUnknown -> R.string.native_ios_latency_slow_unknown to R.string.native_ios_latency_slow_unknown_explanation
    }
