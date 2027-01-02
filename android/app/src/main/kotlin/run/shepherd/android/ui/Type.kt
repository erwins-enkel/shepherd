@file:OptIn(ExperimentalTextApi::class)

package run.shepherd.android.ui

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import run.shepherd.android.R

private fun inter(weight: FontWeight) =
    Font(R.font.inter, weight, variationSettings = FontVariation.Settings(FontVariation.weight(weight.weight)))

/** For everything a person reads. */
val Inter = FontFamily(inter(FontWeight.Normal), inter(FontWeight.Medium), inter(FontWeight.SemiBold), inter(FontWeight.Bold))

/** For what a machine wrote: designations, repositories, code and readouts. */
val Mono = FontFamily(Font(R.font.jetbrains_mono_regular, FontWeight.Normal), Font(R.font.jetbrains_mono_medium, FontWeight.Medium))

/** Material spaces letters for Roboto; DESIGN.md has the normal spacing. */
private fun TextStyle.inter() = copy(fontFamily = Inter, letterSpacing = 0.sp)

internal val ShepherdType =
    with(Typography()) {
        Typography(
            displayLarge.inter(),
            displayMedium.inter(),
            displaySmall.inter(),
            headlineLarge.inter(),
            headlineMedium.inter(),
            headlineSmall.inter(),
            titleLarge.inter(),
            titleMedium.inter(),
            titleSmall.inter(),
            bodyLarge.inter(),
            bodyMedium.inter(),
            bodySmall.inter(),
            labelLarge.inter(),
            labelMedium.inter(),
            labelSmall.inter(),
        )
    }
