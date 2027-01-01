package run.shepherd.android.herd

import java.util.Locale
import run.shepherd.android.R
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.queues.DoneRules

/** One session as the list shows it (`IOSSessionListPresentation.card`). */
data class SessionCard(
    val id: String,
    val title: String,
    val prompt: String,
    /** The status shown: running for a blocked session that still works. */
    val status: SessionStatus,
    val readyToMerge: Boolean,
    val shelved: Boolean,
    val age: String,
    val summary: String?,
    val badges: List<SessionBadge>,
    val progress: HerdStepper,
    val metadata: List<Words>,
    /** Null unless the agent is working. */
    val fuse: FuseInput?,
    /** The fuse in words: how long ago the last activity was. */
    val recency: Words?,
) {
    /** The status in words, as the dot shows it. */
    val statusWords: Words
        get() = statusWords(progress, readyToMerge, status)

    companion object {
        /** For a session that is listed without its card. */
        fun statusOf(session: Session, data: HerdData): Words {
            val stage = HerdClassifier.deriveStage(session, data.git[session.id], data.verdicts[session.id], session.id in data.criticRunning)
            return statusWords(HerdStepper(stage), session.readyToMerge, data.shown(session))
        }

        private fun statusWords(progress: HerdStepper, readyToMerge: Boolean, status: SessionStatus): Words =
            when {
                progress.info.terminal != null -> progress.description.first()
                readyToMerge -> words(R.string.status_ready_to_merge)
                else -> words(statusText(status))
            }

        /** [machine]: where a mirrored session runs. Two machines may use the same task name. */
        fun of(session: Session, data: HerdData, showCli: Boolean, now: Long, machine: String? = null): SessionCard {
            val git = data.git[session.id]
            val verdict = data.verdicts[session.id]
            val reviewing = session.id in data.criticRunning
            val block = data.blocks[session.id]
            val activity = data.activity[session.id]
            val gate = data.planGates[session.id]
            val shown = data.shown(session)
            val badges = SessionBadges.items(session, block, git, verdict, reviewing, showCli, now).toMutableList()
            ClaudeShip.badge(git)?.let { badges.add(badges.indexOfFirst { badge -> badge.id == "pr" } + 1, it) }
            PlanGateChip.badge(session, gate, session.id in data.planReviewRunning)?.let(badges::add)
            if (GoalChip.of(session) != null) badges += SessionBadge("goal", words(R.string.goalchip_label), Tint.Muted)
            val asks = session.planPhase == Session.PlanPhase.planning && PlanGateChip.questionsUnanswered(gate)
            if (asks || session.autopilotPaused || block?.shape == BlockReason.Shape.yesMinusNo)
                badges += SessionBadge("answer", words(R.string.hold_cta_answer), Tint.Blue)
            val fuse = if (shown == SessionStatus.running) FuseInput.of(activity) else null
            val recap = data.recaps[session.id]?.takeIf { it.state == RecapState.ready }
            val model = activity?.runtimeModel ?: session.runtimeModel ?: session.model
            val effort = activity?.runtimeEffort ?: session.runtimeEffort ?: session.effort
            return SessionCard(
                id = session.id,
                title = session.name,
                prompt = session.prompt,
                status = shown,
                readyToMerge = session.readyToMerge,
                shelved = session.shelved == true,
                age = elapsed(session.createdAt, now),
                summary = (recap?.headline ?: activity?.summary)?.ifEmpty { null },
                badges = badges,
                progress = HerdStepper(HerdClassifier.deriveStage(session, git, verdict, reviewing)),
                metadata =
                    listOfNotNull(
                        Words.Plain(listOfNotNull(machine, session.desig).joinToString(" · ")),
                        model?.ifEmpty { null }?.let { Words.Plain(modelLabel(it)) },
                        effort?.ifEmpty { null }?.let(::effortLabel),
                    ),
                fuse = fuse,
                recency = fuse?.let { recency(it, now) },
            )
        }

        private fun recency(fuse: FuseInput, now: Long): Words =
            if (fuse.lastActivityTs == 0L) words(R.string.activity_starting)
            else words(R.string.activity_active, DoneRules.ago(now - fuse.lastActivityTs))

        fun statusText(status: SessionStatus): Int =
            when (status) {
                SessionStatus.running -> R.string.status_working
                SessionStatus.idle -> R.string.status_idle
                SessionStatus.blocked -> R.string.status_blocked
                SessionStatus.done -> R.string.status_done
                SessionStatus.archived -> R.string.status_archived
                SessionStatus.unknown_default_open_api -> R.string.android_unknown
            }

        private val modelId = Regex("""claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-\d{8})?""")

        /** Aliases such as "sonnet" stay: which version they meant is unknown. */
        private fun modelLabel(model: String): String {
            val (family, major, minor) = modelId.matchEntire(model)?.destructured ?: return model
            return family.replaceFirstChar { it.titlecase(Locale.ROOT) } + " $major" + if (minor.isEmpty()) "" else ".$minor"
        }

        fun effortLabel(effort: String): Words =
            when (effort) {
                "low" -> words(R.string.effort_label_low)
                "medium" -> words(R.string.effort_label_medium)
                "high" -> words(R.string.effort_label_high)
                "xhigh" -> words(R.string.effort_label_xhigh)
                "max" -> words(R.string.effort_label_max)
                "ultra" -> words(R.string.effort_label_ultra)
                else -> Words.Plain(effort)
            }

        /** The same units and thresholds as in the web app. */
        fun elapsed(since: Long, now: Long): String {
            val seconds = ((now - since) / 1_000).coerceAtLeast(0)
            val minutes = seconds / 60
            val hours = minutes / 60
            return when {
                minutes < 60 -> String.format(Locale.ROOT, "%02d:%02d", minutes, seconds % 60)
                hours < 24 -> String.format(Locale.ROOT, "%dh %02dm", hours, minutes % 60)
                else -> String.format(Locale.ROOT, "%dd %02dh", hours / 24, hours % 24)
            }
        }
    }
}
