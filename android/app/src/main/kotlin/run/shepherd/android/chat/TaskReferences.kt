package run.shepherd.android.chat

import java.util.Locale
import run.shepherd.android.api.models.Session

/** Task names (TASK-31) in the chat that open the session they name. Ported from `SessionDesigLinks.swift`. */
object TaskReferences {
    // Not inside a longer word, a path ("shepherd/task-31") or a longer number.
    private val token = Regex("""(?<![A-Za-z0-9_/-])TASK-\d+(?![A-Za-z0-9_-])""", RegexOption.IGNORE_CASE)

    /**
     * Upper-case name to session id, for the sessions on the same machine as [session]: two machines
     * may use the same name.
     */
    fun index(sessions: List<Session>, session: Session): Map<String, String> =
        sessions
            .filter { it.host?.instanceId == session.host?.instanceId }
            .associate { it.desig.uppercase(Locale.ROOT) to it.id }

    /** [text] with its known task names marked, except in code and in links. */
    fun link(text: StyledText, known: Map<String, String>): StyledText {
        if (known.isEmpty()) return text
        val taken = text.spans.filter { it.style is TextStyle.Code || it.style is TextStyle.Web }
        val found =
            token.findAll(text.text).mapNotNull { match ->
                val start = match.range.first
                val end = match.range.last + 1
                known[match.value.uppercase(Locale.ROOT)]
                    ?.takeIf { taken.none { it.start < end && start < it.end } }
                    ?.let { StyledText.Span(start, end, TextStyle.Session(it)) }
            }
        return text.copy(spans = text.spans + found)
    }
}
