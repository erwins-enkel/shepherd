package run.shepherd.android.queues

import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.task.TaskDraft

/** Where the session is whose steps are still owed (`owedSessionState` in `post-merge-steps.svelte.ts`). */
enum class OwedSession {
    Live,

    /** It can be brought back. */
    Archived,

    /** It was deleted, or there never was one: an epic's record. */
    Gone,
}

object OwedRules {
    /** [live] are the sessions in the herd. A server that doesn't say whether a session exists is taken as having none. */
    fun session(record: PostMergeSteps, live: Set<String>): OwedSession =
        when {
            record.sessionId in live -> OwedSession.Live
            record.sessionExists == true -> OwedSession.Archived
            else -> OwedSession.Gone
        }

    /** The steps may change production, so nobody but the operator answers what the agent asks. */
    fun task(record: PostMergeSteps, prompt: String) = TaskDraft(prompt = prompt, repo = record.repoPath, autopilot = false)
}

/** Where an owed card leads once the server has answered. The screen goes there. */
sealed interface OwedWay {
    data class NewTask(val draft: TaskDraft) : OwedWay

    data class Finished(val session: String) : OwedWay
}
