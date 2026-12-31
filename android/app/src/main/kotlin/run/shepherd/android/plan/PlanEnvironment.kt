package run.shepherd.android.plan

import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** Which program, model and effort a plan is written or reviewed with, part by part. */
object PlanEnvironment {
    fun planner(session: Session): List<Words> =
        parts(
            session.agentProvider ?: AgentProvider.claude,
            session.model,
            session.runtimeEffort ?: session.activeEffort ?: session.effort,
        )

    /** The running review counts only when the server knows its program. */
    fun reviewer(running: Reviewer?, gate: PlanGate?): List<Words> =
        if (running?.provider != null) parts(running.provider, running.model, running.effort)
        else parts(gate?.reviewerProvider, gate?.reviewerModel, gate?.reviewerEffort)

    private fun parts(provider: AgentProvider?, model: String?, effort: String?): List<Words> {
        val program =
            when (provider) {
                AgentProvider.claude -> R.string.agent_provider_claude
                AgentProvider.codex -> R.string.agent_provider_codex
                AgentProvider.unknown_default_open_api -> R.string.android_unknown
                null ->
                    return listOfNotNull(
                        words(R.string.planpanel_env_unavailable),
                        model?.let { Words.Plain(it) },
                        effort?.let(EffortSwitch::tier),
                    )
            }
        return listOf(
            words(program),
            model?.let { Words.Plain(it) } ?: words(R.string.newtask_model_default),
            EffortSwitch.tier(effort),
        )
    }
}
