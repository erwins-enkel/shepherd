package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.ComposeReplaceRequest.HandoffMode
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written
import run.shepherd.android.task.RunConfig

/** Goes on in the same session with another CLI, model or effort (`ComposeActions.swift`). */
class ContinueWith(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    private val newId: () -> String,
) {
    data class Choice(
        val provider: AgentProvider,
        val model: String = "default",
        val effort: String = "default",
        val handoff: HandoffMode = HandoffMode.resume,
    )

    var choice by mutableStateOf(Choice(AgentProvider.claude))
        private set

    /** Until the server says so, Mythos isn't offered. */
    var mythosAvailable by mutableStateOf(false)
        private set

    /** The choice that was sent without an answer, and its id: the server carries out one id only once. */
    private var unsettled: Pair<Choice, String>? = null

    val efforts: List<String>
        get() = listOf("default") + RunConfig.efforts(choice.provider, choice.model)

    fun ask() {
        val now = lane.ready(SessionAction.ContinueWith) ?: return
        val provider = now.session.agentProvider.takeIf { it != AgentProvider.unknown_default_open_api }
        choice = Choice(provider ?: AgentProvider.claude)
        lane.open(ActionSheet.ContinueWith)
        lane.scope.launch {
            mythosAvailable =
                try {
                    server.mythosAvailable()
                } catch (_: ServerProblemException) {
                    false
                }
        }
    }

    fun pick(provider: AgentProvider) {
        if (!lane.busy && provider != choice.provider) choice = Choice(provider, handoff = choice.handoff)
    }

    fun pickModel(model: String) {
        if (lane.busy) return
        val effort = choice.effort.takeIf { it in RunConfig.efforts(choice.provider, model) } ?: "default"
        choice = choice.copy(model = model, effort = effort)
    }

    fun pickEffort(effort: String) {
        if (!lane.busy) choice = choice.copy(effort = effort)
    }

    fun pick(handoff: HandoffMode) {
        if (!lane.busy) choice = choice.copy(handoff = handoff)
    }

    fun confirm() {
        if (lane.sheet != ActionSheet.ContinueWith || lane.ready(SessionAction.ContinueWith) == null) return
        val choice = choice
        val requestId = unsettled?.takeIf { it.first == choice }?.second ?: newId()
        unsettled = choice to requestId
        lane.run {
            val result = server.replace(id, request(choice, requestId))
            if (result is Written.Done || result is Written.Refused) unsettled = null
            val session =
                lane.take(result) {
                    words(
                        if (it.code?.startsWith("handoff_") == true) R.string.handoff_failed
                        else R.string.experiment_action_failed
                    )
                } ?: return@run
            lane.sheet = null
            note(session)?.let(lane::warn)
            // The session keeps its id, and no event tells what changed about it.
            lane.refresh()
        }
    }

    private fun request(choice: Choice, requestId: String) =
        ComposeReplaceRequest(
            requestId = requestId,
            agentProvider = choice.provider,
            model = choice.model.takeIf { it != "default" },
            effort = choice.effort.takeIf { it != "default" },
            handoffMode = choice.handoff,
        )

    private fun note(session: Session): Words? {
        val handoff = session.providerHandoff ?: return null
        return when {
            handoff.phase != ProviderHandoffStatus.Phase.observed -> words(R.string.handoff_waiting)
            handoff.gaps.isNotEmpty() -> words(R.string.handoff_partial)
            else -> null
        }
    }
}
