package run.shepherd.android.prompts

import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.server.SessionApi

/** What one session asks and what the operator answered. It outlives the screen, like the chat. */
class SessionPrompts(val questions: AskAnswerFlow, val prompts: PromptAnswer, val scope: CoroutineScope)

/** The prompts of one server's sessions. */
class ServerPrompts(
    private val api: SessionApi,
    /** On the main thread. */
    private val scope: CoroutineScope,
) {
    private val sessions = mutableMapOf<String, SessionPrompts>()

    fun of(session: String): SessionPrompts =
        sessions.getOrPut(session) {
            SessionPrompts(
                AskAnswerFlow { toolUseId, answers -> api.answerAsk(session, toolUseId, answers) },
                PromptAnswer({ promptId, option -> api.answerPrompt(session, promptId, option) }, scope),
                scope,
            )
        }
}
