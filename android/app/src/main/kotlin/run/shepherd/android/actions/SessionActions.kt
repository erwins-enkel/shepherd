package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SessionFeed
import run.shepherd.android.server.Written

/** What a relaunch starts with. */
data class RelaunchForm(
    val repo: String,
    val branch: String,
    val prompt: String,
    /** Null is the repository's own. */
    val sandbox: SandboxProfile?,
    /** The sandbox chosen for the session itself. */
    val submitted: SandboxProfile?,
) {
    val valid: Boolean
        get() = repo.isNotEmpty() && branch.isNotBlank() && prompt.isNotBlank()

    /** Only what differs from [session]: the server takes the rest from there. */
    fun changes(session: Session) =
        RelaunchRequest(
            repoPath = repo.takeIf { it != session.repoPath },
            baseBranch = branch.trim().takeIf { it != session.baseBranch },
            prompt = prompt.takeIf { it != session.prompt },
            sandboxProfile = sandbox.takeIf { it != submitted },
        )

    companion object {
        fun of(session: Session): RelaunchForm {
            val submitted =
                session.launchMetadata?.submittedChoices?.sandboxProfile?.takeIf {
                    it != SandboxProfile.unknown_default_open_api
                }
            return RelaunchForm(session.repoPath, session.baseBranch, session.prompt, submitted, submitted)
        }
    }
}

/** Where the operator goes once a session is gone. */
sealed interface Departure {
    data object Ended : Departure

    data class Replaced(val id: String) : Departure
}

/** What the operator does to one session (`IOSSessionActionState`). It outlives the screen. Used on the main thread. */
class SessionActions(
    private val id: String,
    private val server: ActionServer,
    machines: MachineServer,
    private val current: () -> ActionSituation?,
    refresh: () -> Unit,
    /** Lists the replacement and tells about it there. */
    private val replacedBy: suspend (Session, Feedback?) -> Unit,
    /** Tells about a session that is gone and waits for a machine. */
    held: (Feedback) -> Unit,
    private val scope: CoroutineScope,
    newId: () -> String,
    pullRequest: () -> PrSituation?,
    /** Types into the agent's prompt. See [PrFollowUp] for when the server starts the agent for it. */
    steer: suspend (text: String) -> SendProblem?,
    readGit: suspend () -> GitState?,
    now: () -> Long,
) {
    private val lane = ActionLane(current, refresh, scope)

    /** The session's own screen is up, not just its card in the list. */
    private var inDetail = false

    /** Set once the session is gone while its own screen is up, which takes it. A restored session has the same id. */
    var departure by mutableStateOf<Departure?>(null)

    val end = Decommission(id, server, lane) { depart(Departure.Ended) }
    val continueWith = ContinueWith(id, server, lane, newId, machines, replacedBy, held, ::depart)
    private val judged: () -> PrSituation? = { pullRequest()?.let(::ruled) }
    val merge = PrMerge(id, server, lane, judged) { depart(Departure.Ended) }
    val followUp = PrFollowUp(id, server, steer, lane, judged)
    val panel = PullRequestPanel(id, server, lane, pullRequest, readGit)
    val pulse = SessionPulse(id, server, lane, pullRequest, { autopilot?.let { it.on ?: it.untold } == true }, now)

    val busy: Boolean
        get() = lane.busy

    val feedback: Feedback?
        get() = lane.feedback

    val sheet: ActionSheet?
        get() = lane.sheet

    var name by mutableStateOf("")
    var amendment by mutableStateOf("")
    var steer by mutableStateOf(true)
    var relaunch by mutableStateOf<RelaunchForm?>(null)

    /** The repositories to relaunch in; null while they are unknown. */
    var repos by mutableStateOf<List<Repo>?>(null)
        private set

    var reposFailed by mutableStateOf(false)
        private set

    /** The defaults of the session's repository; null while they are unknown. */
    var repo by mutableStateOf<RepoConfig?>(null)
        private set

    fun dismiss() = lane.dismiss()

    private fun depart(to: Departure) {
        if (inDetail) departure = to
    }

    /** The session's own screen came up. */
    fun enter() {
        inDetail = true
    }

    /** The screen that shows the session or its sheet went away. */
    fun leave() {
        inDetail = false
        departure = null
        lane.leave()
        end.leave()
        merge.leave()
        pulse.leave()
    }

    fun dismissFeedback() {
        lane.feedback = null
    }

    fun say(feedback: Feedback) {
        lane.feedback = feedback
    }

    /** Runs [action], or opens the sheet that asks first. */
    fun choose(action: SessionAction) {
        val session = lane.ready(action)?.session ?: return
        when (action) {
            SessionAction.Stop ->
                send({ server.stop(id) }, { words(R.string.cardmenu_stop_failed, session.name) }) {
                    words(R.string.cardmenu_stop_toast, session.name)
                }
            SessionAction.Resume ->
                send({ server.resume(id) }, { words(R.string.cardmenu_resume_failed, session.name) }) {
                    words(R.string.native_actions_resumed, session.name)
                }
            SessionAction.Ready -> {
                val ready = !session.readyToMerge
                send({ server.ready(id, ready) }, ::failed) {
                    words(if (ready) R.string.native_actions_ready_on else R.string.native_actions_ready_off)
                }
            }
            SessionAction.Shelve -> {
                val shelved = session.shelved != true
                val failed = words(if (shelved) R.string.cardmenu_shelve_failed else R.string.cardmenu_unshelve_failed, session.name)
                // The session moves in the list, which says enough.
                lane.run { lane.take(server.shelve(id, shelved), refused = { failed }) }
            }
            SessionAction.Recap ->
                send({ server.recap(id) }, { words(R.string.recap_regenerate_failed) }) {
                    words(R.string.native_actions_recap_requested)
                }
            SessionAction.Rename -> {
                name = session.name
                lane.open(ActionSheet.Rename)
            }
            SessionAction.Amend -> {
                amendment = ""
                steer = true
                lane.open(ActionSheet.Amend)
            }
            SessionAction.Relaunch -> {
                relaunch = RelaunchForm.of(session)
                lane.open(ActionSheet.Relaunch)
                reposFailed = false
                scope.launch {
                    val read = orNull { server.repos() }
                    repos = read ?: repos
                    reposFailed = read == null
                }
            }
            SessionAction.RelaunchTrusted -> lane.open(ActionSheet.RelaunchTrusted)
            SessionAction.ContinueWith -> continueWith.ask()
            SessionAction.End -> end.ask()
        }
    }

    private fun <T> send(
        request: suspend () -> Written<T>,
        refused: (Written.Refused) -> Words,
        done: (T) -> Words,
    ) = lane.run { lane.take(request(), refused = refused)?.let { lane.done(done(it)) } }

    private fun failed(refusal: Written.Refused) = words(R.string.native_actions_failed, refusal.reason)

    /** Whether what the open sheet asks for is filled in and can be sent. */
    val canSubmit: Boolean
        get() =
            when (lane.sheet) {
                ActionSheet.Rename ->
                    lane.ready(SessionAction.Rename)?.let { name.isNotBlank() && name.trim() != it.session.name.trim() } == true
                ActionSheet.Amend ->
                    lane.ready(SessionAction.Amend) != null && amendment.isNotBlank() && amendmentRoom >= 0
                ActionSheet.Relaunch -> lane.ready(SessionAction.Relaunch) != null && relaunch?.valid == true
                ActionSheet.RelaunchTrusted -> lane.ready(SessionAction.RelaunchTrusted) != null
                ActionSheet.ContinueWith -> lane.ready(SessionAction.ContinueWith) != null
                // These have their own rules.
                ActionSheet.End,
                ActionSheet.Merge,
                ActionSheet.Comments,
                ActionSheet.ClosePr,
                ActionSheet.RequestReview,
                null -> false
            }

    /** The characters an amendment has left. */
    val amendmentRoom: Int
        get() = MAX_AMENDMENT - amendment.trim().length

    /** Sends the open sheet. What was typed stays until the server took it. */
    fun submit() {
        if (!canSubmit) return
        val session = current()?.session ?: return
        when (lane.sheet) {
            ActionSheet.Rename -> rename()
            ActionSheet.Amend -> amend()
            ActionSheet.Relaunch -> relaunch?.let { relaunch(it.changes(session)) }
            ActionSheet.RelaunchTrusted -> relaunch(RelaunchRequest(sandboxProfile = SandboxProfile.trusted))
            ActionSheet.ContinueWith -> continueWith.confirm()
            ActionSheet.End,
            ActionSheet.Merge,
            ActionSheet.Comments,
            ActionSheet.ClosePr,
            ActionSheet.RequestReview,
            null -> Unit
        }
    }

    private fun rename() {
        val name = name.trim()
        lane.run {
            val result =
                lane.take(server.rename(id, name)) {
                    words(
                        if (it.reason == "name_taken") R.string.viewport_rename_name_taken
                        else R.string.viewport_rename_failed
                    )
                } ?: return@run
            lane.sheet = null
            // An open pull request holds on to its branch.
            val kept = !result.branchRenamed && result.session.branch != null
            lane.done(
                if (kept) words(R.string.viewport_rename_branch_kept)
                else words(R.string.toast_renamed, result.session.name)
            )
        }
    }

    private fun amend() {
        val text = amendment.trim()
        val steer = steer
        lane.run {
            val steered = lane.take(server.amend(id, text, steer)) { words(R.string.amend_failed) } ?: return@run
            lane.sheet = null
            when {
                !steer -> lane.done(words(R.string.amend_recorded))
                steered -> lane.done(words(R.string.amend_recorded_and_steered))
                else -> lane.warn(words(R.string.amend_recorded_not_steered))
            }
        }
    }

    private fun relaunch(changes: RelaunchRequest) = lane.run {
        val result =
            lane.take(server.relaunch(id, changes)) {
                when (it.code) {
                    "in_progress" -> words(R.string.relaunch_in_progress)
                    "issue_unresolved" -> words(R.string.relaunch_issue_unresolved)
                    else -> failed(it)
                }
            } ?: return@run
        lane.sheet = null
        val done = Feedback(words(R.string.relaunch_done, result.session.desig), Feedback.Tone.Done)
        replacedBy(result.session, done)
        if (result.archived) depart(Departure.Replaced(result.session.id))
        else lane.warn(words(R.string.relaunch_archive_failed))
    }

    val situation: ActionSituation?
        get() = current()

    val autopilot: Switch?
        get() = current()?.let { ActionRules.autopilot(it, repo) }

    val autoMerge: Switch?
        get() = current()?.let { ActionRules.autoMerge(it, repo) }

    /**
     * The repository leaves rebases and CI fixes to PR Steward. Off while that is unknown, as on a connected
     * machine, whose repositories this server doesn't have.
     */
    val stewardDefers: Boolean
        get() = current()?.session?.let { it.host == null } == true && repo?.claudeShipStewardDefer == true

    /** [at] with what the repository's rules add to it. Those of a connected machine stay unknown. */
    fun ruled(at: PrSituation): PrSituation =
        at.copy(criticOn = repo?.criticEnabled?.takeIf { at.session.host == null })

    /** Reads the repository's defaults and rules. Those of another machine aren't to be had. */
    fun loadRepo() {
        val path = current()?.session?.takeIf { it.host == null }?.repoPath ?: return
        scope.launch { repo = orNull { server.repoConfig(path) } ?: repo }
    }

    /** The switch follows the server's word, not the tap. */
    fun setAutopilot(on: Boolean) {
        if (autopilot?.settable == true) automate({ server.autopilot(id, on) }, R.string.session_autopilot_toggle_failed)
    }

    fun setAutoMerge(on: Boolean) {
        if (autoMerge?.settable == true) automate({ server.autoMerge(id, on) }, R.string.android_automerge_failed)
    }

    private fun automate(request: suspend () -> Written<Unit>, failed: Int) = lane.run {
        lane.take(request()) { words(failed) }
    }

    private suspend fun <T> orNull(read: suspend () -> T): T? =
        try {
            read()
        } catch (_: ServerProblemException) {
            null
        }

    companion object {
        /** In UTF-16 units, as the server counts. */
        const val MAX_AMENDMENT = 2_000
    }
}

/** The actions on one server's sessions and on those of its machines. */
class ServerActions(
    /** For the sessions of a connected machine; null is the server itself. */
    private val server: (host: String?) -> ActionServer,
    private val machines: MachineServer,
    private val feed: SessionFeed,
    serverName: () -> String,
    /** On the main thread. */
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val newId: () -> String,
    private val steer: suspend (id: String, host: String?, text: String) -> SendProblem?,
    private val readGit: suspend (id: String, host: String?) -> GitState?,
    private val held: (Feedback) -> Unit,
) {
    /** By id and machine: the same id on another machine is another session. */
    private val sessions = mutableMapOf<Pair<String, String?>, SessionActions>()

    val merged = ClearMerged(server(null), serverName, { feed.state.value.live }, feed::refresh, scope)

    fun of(id: String, host: String?): SessionActions =
        sessions.getOrPut(id to host) {
            SessionActions(
                id,
                server(host),
                machines,
                { ActionSituation.of(feed.state.value, id, now())?.takeIf { it.session.host?.instanceId == host } },
                feed::refresh,
                { session, done ->
                    feed.add(session)
                    done?.let(of(session.id, session.host?.instanceId)::say)
                },
                held,
                scope,
                newId,
                { PrSituation.of(feed.state.value, id, now())?.takeIf { it.session.host?.instanceId == host } },
                { steer(id, host, it) },
                { readGit(id, host) },
                now,
            )
        }
}
