package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.ComposeReplaceRequest.HandoffMode
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionMoveRequest
import run.shepherd.android.api.models.SessionMoveRequestTarget
import run.shepherd.android.api.models.SessionMoveResponse
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.machines.MachineWords
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written
import run.shepherd.android.task.RunConfig

/**
 * Goes on in the same session with another CLI, model or effort (`ComposeActions.swift`), or moves its work to
 * another machine (`ComposeContinuation.swift`).
 */
class ContinueWith(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    private val newId: () -> String,
    private val machineServer: MachineServer,
    /** Lists the moved session and says there what is left to do. */
    private val replacedBy: suspend (Session, Feedback?) -> Unit,
    /** Says it where the tasks are that wait for a machine: the session is gone. */
    private val held: (Feedback) -> Unit,
    private val depart: (Departure) -> Unit,
) {
    data class Choice(
        val provider: AgentProvider,
        val model: String = "default",
        val effort: String = "default",
        val handoff: HandoffMode = HandoffMode.resume,
        /** The machine it moves to; null keeps it here. */
        val target: SessionHost? = null,
    )

    var choice by mutableStateOf(Choice(AgentProvider.claude))
        private set

    /** Until the server says so, Mythos isn't offered. */
    var mythosAvailable by mutableStateOf(false)
        private set

    /** Where the session can go on, this server first. Empty when there is no choice. */
    var machines by mutableStateOf(emptyList<SessionHost>())
        private set

    /** It isn't known whether there are other machines. */
    var machinesFailed by mutableStateOf(false)
        private set

    private var withoutCheckout = emptySet<String>()
    private var asking: Job? = null

    fun needsClone(machine: SessionHost): Boolean = machine.instanceId in withoutCheckout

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
        askMachines(now.session)
    }

    private fun askMachines(session: Session) {
        asking?.cancel()
        machines = emptyList()
        machinesFailed = false
        if (!canMove(session)) return
        asking =
            lane.scope.launch {
                val preview =
                    try {
                        machineServer.preview(PlacementRequest(session.repoPath))
                    } catch (_: ServerProblemException) {
                        machinesFailed = true
                        return@launch
                    }
                withoutCheckout = preview?.withoutCheckout.orEmpty().toSet()
                machines = preview?.takeIf { it.active }?.machines.orEmpty().takeIf { it.size > 1 }.orEmpty()
            }
    }

    /** Only work on a branch of its own can go elsewhere. */
    private fun canMove(session: Session) = session.host == null && session.isolated && !session.branch.isNullOrEmpty()

    fun pick(machine: SessionHost) {
        if (!lane.busy) choice = choice.copy(target = machine.takeIf { it.instanceId != machines.firstOrNull()?.instanceId })
    }

    fun pick(provider: AgentProvider) {
        if (!lane.busy && provider != choice.provider) choice = Choice(provider, handoff = choice.handoff, target = choice.target)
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
        if (choice.target != null) return move(choice, choice.target)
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

    private fun move(choice: Choice, target: SessionHost) = lane.run {
        val request =
            SessionMoveRequest(
                SessionMoveRequestTarget(target.instanceId),
                agentProvider = choice.provider,
                model = choice.model.takeIf { it != "default" },
                effort = choice.effort.takeIf { it != "default" },
                handoffMode =
                    if (choice.handoff == HandoffMode.summarize) SessionMoveRequest.HandoffMode.summarize
                    else SessionMoveRequest.HandoffMode.resume,
            )
        val result = server.move(id, request)
        if (result == Written.Lost) {
            // It may run there by now, so the sheet doesn't offer it again.
            lane.sheet = null
            lane.warn(words(R.string.experiment_move_unknown, target.name))
            lane.refresh()
            return@run
        }
        val moved = lane.take(result) { failure(it, target.name) } ?: return@run
        lane.sheet = null
        val note = note(moved, target.name)
        val session = moved.session
        when {
            session != null -> {
                replacedBy(session, note)
                depart(Departure.Replaced(session.id))
            }
            note == null -> Unit
            moved.archived -> {
                held(note)
                depart(Departure.Ended)
            }
            else -> lane.feedback = note
        }
    }

    private fun note(moved: SessionMoveResponse, machine: String): Feedback? =
        listOfNotNull(
                if (moved.held == true) words(R.string.experiment_move_held, machine) else null,
                if (!moved.archived) words(R.string.experiment_move_not_archived, machine) else null,
            )
            .takeIf { it.isNotEmpty() }
            ?.let { Feedback(it.joined("\n"), Feedback.Tone.Warning) }

    private fun failure(refusal: Written.Refused, machine: String): Words =
        when (refusal.code) {
            "handoff_push_failed",
            "handoff_commit_failed" -> words(R.string.experiment_move_push_failed, refusal.reason)
            "move_merging" -> words(R.string.experiment_move_merging)
            "move_no_branch" -> words(R.string.experiment_move_no_branch)
            "move_unsupported_kind" -> words(R.string.experiment_move_unsupported)
            "handoff_in_progress",
            "in_progress" -> words(R.string.experiment_move_in_progress)
            "move_project_missing_here" -> words(R.string.experiment_move_project_missing_here)
            else -> refusal.machine?.let { MachineWords.failure(it, machine) } ?: words(R.string.experiment_action_failed)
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
