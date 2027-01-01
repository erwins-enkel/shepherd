package run.shepherd.android.repo

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigPatch

/** A bot's login as the server wants it, or why it isn't one. */
sealed interface BotCheck {
    data class Valid(val login: String) : BotCheck

    enum class Invalid(@StringRes val text: Int) : BotCheck {
        Empty(R.string.reposettings_review_bots_err_empty),
        Malformed(R.string.reposettings_review_bots_err_invalid),
        Duplicate(R.string.reposettings_review_bots_err_duplicate),
        Full(R.string.reposettings_review_bots_err_full),
    }
}

/** Review feedback and Claude Code Review (`IOSReviewFeedbackSettings.swift`, `IOSClaudeReviewSettings.swift`). */
object ReviewRules {
    val presetBots = listOf("coderabbitai", "copilot-pull-request-reviewer", "copilot", "claude")
    val feedbackModes = listOf("off", "manual", "autopilot", "always")
    private const val MAX_BOTS = 20
    private val login = Regex("[a-z0-9][a-z0-9-]{0,38}")

    fun checkBot(raw: String, existing: List<String>): BotCheck {
        val bot = raw.trim().lowercase().removeSuffix("[bot]")
        return when {
            bot.isEmpty() -> BotCheck.Invalid.Empty
            !login.matches(bot) -> BotCheck.Invalid.Malformed
            bot in existing -> BotCheck.Invalid.Duplicate
            existing.size >= MAX_BOTS -> BotCheck.Invalid.Full
            else -> BotCheck.Valid(bot)
        }
    }

    fun isPreset(bots: List<String>): Boolean = bots.size == presetBots.size && bots.containsAll(presetBots)

    /** An older server doesn't know the switch. */
    fun claudeReviewSupported(config: RepoConfig): Boolean = config.claudeReviewSkipsCritic != null

    /** What is stored only counts while the Critic is on in a repository with a forge. */
    fun claudeReviewOn(config: RepoConfig): Boolean =
        config.claudeReviewSkipsCritic == true && config.criticEnabled && !config.localOnly

    /** Why the switch can't be changed. */
    fun claudeReviewLock(config: RepoConfig): Int? =
        if (config.localOnly) R.string.automation_lightweight_unavailable
        else claudeReviewLock(config.criticEnabled, config.draftMode, config.signoffAuthority)

    fun claudeReviewLock(critic: Boolean, draft: Boolean, signoff: String): Int? =
        when {
            !critic -> R.string.automation_claudereview_needs_critic
            draft && signoff == "critic" -> R.string.automation_claudereview_needs_signoff
            else -> null
        }

    /**
     * A draft that only the Critic signs off would wait forever while Claude Code Review replaces it, and the
     * server refuses that pair. So the sign-off becomes yours.
     */
    fun mergePatch(mode: MergeMode, config: RepoConfig): RepoConfigPatch {
        val patch = RepoSettingsForm.mergePatch(mode)
        val waitsForever =
            mode == MergeMode.Draft &&
                config.criticEnabled &&
                config.claudeReviewSkipsCritic == true &&
                config.signoffAuthority == "critic"
        return if (waitsForever) patch.copy(signoffAuthority = "human") else patch
    }

    /** A label and its text each. */
    val claudeReviewSections =
        listOf(
            R.string.native_ios_claudereview_tip_cost_label to R.string.native_ios_claudereview_tip_cost,
            R.string.native_ios_claudereview_tip_merge_label to R.string.native_ios_claudereview_tip_merge,
            R.string.native_ios_claudereview_tip_fallback_label to R.string.native_ios_claudereview_tip_fallback,
            R.string.native_ios_claudereview_tip_requires_label to R.string.native_ios_claudereview_tip_requires,
        )

    val resolveSections =
        listOf(
            R.string.tooltip_review_resolve_what to R.string.tooltip_review_resolve_what_body,
            R.string.tooltip_review_resolve_when to R.string.tooltip_review_resolve_when_body,
            R.string.tooltip_review_resolve_cost to R.string.tooltip_review_resolve_cost_body,
            R.string.tooltip_review_resolve_resume to R.string.tooltip_review_resolve_resume_body,
        )
}
