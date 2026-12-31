package run.shepherd.android.task

import androidx.annotation.StringRes
import run.shepherd.android.R

/** How a model is listed (`ModelGuidance.swift`). */
data class ModelName(
    /** Null when the model has no name besides its ID. */
    @StringRes val label: Int?,
    /** What it is good for; null when nothing is known about it. */
    @StringRes val tag: Int? = null,
    /** One to four `$`. */
    val cost: String = "",
)

fun modelName(model: String): ModelName = names[model] ?: ModelName(null)

private val names: Map<String, ModelName> = buildMap {
    fun tagged(@StringRes tag: Int, cost: Int, vararg models: Pair<String, Int?>) {
        for ((model, label) in models) put(model, ModelName(label, tag, "$".repeat(cost)))
    }
    put("default", ModelName(R.string.newtask_model_default))
    tagged(
        R.string.model_tag_max,
        4,
        "claude-mythos-5-2" to R.string.model_label_mythos_5_2,
        "claude-mythos-5-1" to R.string.model_label_mythos_5_1,
        "fable" to R.string.model_configured_fable_latest,
        "claude-fable-5-2" to R.string.model_label_fable_5_2,
        "claude-fable-5-1" to R.string.model_label_fable_5_1,
        "gpt-6.3-astra" to null,
        "gpt-6.2-astra" to null,
        "gpt-6-astra" to null,
        "gpt-5.5" to null,
        "gpt-5.6-sol" to null,
    )
    tagged(
        R.string.model_tag_long_context,
        4,
        "opus[1m]" to R.string.model_configured_opus_1m_latest,
        "claude-opus-5-6[1m]" to R.string.model_label_opus_5_6_1m,
        "claude-opus-5-5[1m]" to R.string.model_label_opus_5_5_1m,
        "claude-opus-5[1m]" to R.string.model_label_opus_5_1m,
    )
    tagged(
        R.string.model_tag_long_context,
        3,
        "sonnet[1m]" to R.string.model_configured_sonnet_1m_latest,
        "claude-sonnet-5-6[1m]" to R.string.model_label_sonnet_5_6_1m,
        "claude-sonnet-5-5[1m]" to R.string.model_label_sonnet_5_5_1m,
    )
    tagged(
        R.string.model_tag_strong,
        3,
        "opus" to R.string.model_configured_opus_latest,
        "claude-opus-5-6" to R.string.model_label_opus_5_6,
        "claude-opus-5-5" to R.string.model_label_opus_5_5,
        "claude-opus-5" to R.string.model_label_opus_5,
        "gpt-6.2-sol" to null,
        "gpt-6.1-sol" to null,
        "gpt-6-sol" to null,
        "gpt-5.4" to null,
        "o3" to null,
    )
    tagged(R.string.model_tag_balanced, 3, "gpt-5.6-terra" to null)
    tagged(
        R.string.model_tag_balanced,
        2,
        "sonnet" to R.string.model_configured_sonnet_latest,
        "claude-sonnet-5-6" to R.string.model_label_sonnet_5_6,
        "claude-sonnet-5-5" to R.string.model_label_sonnet_5_5,
        "gpt-6.1-terra" to null,
        "gpt-5.3-codex" to null,
        "gpt-5.1-codex" to null,
        "gpt-5.1" to null,
    )
    tagged(
        R.string.model_tag_budget,
        1,
        "haiku" to null,
        "gpt-6-luna" to null,
        "gpt-5.6-luna" to null,
        "gpt-5-codex" to null,
        "gpt-5" to null,
    )
    put("codex-latest-sol", ModelName(R.string.model_configured_codex_sol_latest))
    put("codex-latest-astra", ModelName(R.string.model_configured_codex_astra_latest))
    put("codex-latest-terra", ModelName(R.string.model_configured_codex_terra_latest))
    put("codex-latest-luna", ModelName(R.string.model_configured_codex_luna_latest))
}
