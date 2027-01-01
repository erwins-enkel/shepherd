package run.shepherd.android.steers

import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.ComposeSteerInput

/** The server's rules for saved steers (`validateSteers` in `src/validate.ts`), and changes to the list. */
object SteerRules {
    const val MAX_STEERS = 40
    const val MAX_LABEL = 60
    const val MAX_TEXT = 4000
    private const val MAX_EMOJI = 8

    fun valid(steer: ComposeSteer): Boolean {
        val emoji = steer.emoji.orEmpty().trim()
        return steer.label.trim().length in 1..MAX_LABEL &&
            steer.text.trim().length in 1..MAX_TEXT &&
            emoji.codePointCount(0, emoji.length) <= MAX_EMOJI &&
            (steer.inSteerBar || steer.onIssues)
    }

    fun upserted(steers: List<ComposeSteer>, steer: ComposeSteer): List<ComposeSteer> =
        if (steers.any { it.id == steer.id }) steers.map { if (it.id == steer.id) steer else it } else steers + steer

    fun removed(steers: List<ComposeSteer>, id: String): List<ComposeSteer> = steers.filter { it.id != id }

    /**
     * Puts a steer right before or [after] its [neighbour] on the screen. Steers that aren't shown in between
     * keep their order. Nothing changes when one of the two is gone.
     */
    fun moved(steers: List<ComposeSteer>, id: String, neighbour: String, after: Boolean): List<ComposeSteer> {
        val steer = steers.firstOrNull { it.id == id } ?: return steers
        val rest = removed(steers, id)
        val index = rest.indexOfFirst { it.id == neighbour }
        if (index < 0) return steers
        val target = if (after) index + 1 else index
        return rest.take(target) + steer + rest.drop(target)
    }

    fun input(steer: ComposeSteer) =
        ComposeSteerInput(
            label = steer.label,
            text = steer.text,
            id = steer.id,
            emoji = steer.emoji,
            inSteerBar = steer.inSteerBar,
            onIssues = steer.onIssues,
            repos = steer.repos,
            agentProviders = steer.agentProviders,
        )
}
