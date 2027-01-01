package run.shepherd.android.queues

import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DiagnosticState
import run.shepherd.android.api.models.DiagnosticsSnapshot
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.task.Readiness

/** What a server says about its CLIs, and how the operator wants them chosen. */
data class LaunchFacts(val diagnostics: DiagnosticsSnapshot, val settings: Settings)

/** What decides which CLI works on a server. [facts] is null until they were read. */
data class Launch(val facts: LaunchFacts?, val limits: UsageLimits?)

/** Null leaves it to the repository's own default, `"default"` is the CLI's. */
data class StartChoice(val provider: AgentProvider, val model: String? = null, val effort: String? = null)

/** What the operator is asked. Every one of [providers] works on every server the work goes to. */
data class StartQuestion(val providers: List<AgentProvider>, val suggested: AgentProvider, val mythosAvailable: Boolean)

sealed interface StartPlan<out S> {
    data class Ask(val question: StartQuestion) : StartPlan<Nothing>

    /** No choice means that the server decides. */
    data class Go<S>(val choices: Map<S, StartChoice?>) : StartPlan<S>
}

/** What became of the issues of one start. */
data class StartOutcome(
    val sessions: List<Session>,
    /** They no longer wait: started, held or already being worked on. */
    val settled: List<UpNextItem>,
    val failed: List<UpNextItem>,
    /** The answer doesn't say. */
    val unclear: List<UpNextItem>,
    val feedback: Feedback,
)

/** How issues are started (`up-next-start.svelte.ts`, `UpNextState.swift`). */
object StartRules {
    val providers = listOf(AgentProvider.claude, AgentProvider.codex)

    fun readyProviders(diagnostics: DiagnosticsSnapshot?): List<AgentProvider> =
        providers.filter { provider ->
            diagnostics?.checks.orEmpty().any { it.id == provider.value && it.state == DiagnosticState.ok }
        }

    /** The server's own CLI, or the other one if the server would hold back what the first one starts. */
    fun suggested(launch: Launch): AgentProvider {
        val settings = launch.facts?.settings
        val default = settings?.defaultAgentProvider?.takeIf { it in providers } ?: AgentProvider.claude
        val other = providers.first { it != default }
        val ready = readyProviders(launch.facts?.diagnostics)
        return if (ready.size == providers.size && Readiness.holdLikely(settings, launch.limits, default)) other else default
    }

    /** What the operator can choose for all [servers]; null when they have no CLI in common. */
    fun question(servers: Collection<Launch>): StartQuestion? {
        val common = providers.filter { provider -> servers.all { provider in readyProviders(it.facts?.diagnostics) } }
        if (servers.isEmpty() || common.isEmpty()) return null
        return StartQuestion(
            common,
            servers.map(::suggested).firstOrNull { it in common } ?: common.first(),
            servers.all { it.facts?.settings?.mythosAvailable == true },
        )
    }

    fun <S> plan(servers: Map<S, Launch>): StartPlan<S> {
        val asks =
            servers.values.any { launch ->
                readyProviders(launch.facts?.diagnostics).size > 1 && launch.facts?.settings?.upnextSkipCliPicker != true
            }
        val question = if (asks) question(servers.values) else null
        val only = question?.providers?.singleOrNull()
        return when {
            only != null -> StartPlan.Go(servers.mapValues { StartChoice(only) })
            question != null -> StartPlan.Ask(question)
            else -> StartPlan.Go(servers.mapValues { own(it.value) })
        }
    }

    private fun own(launch: Launch): StartChoice? {
        val ready = readyProviders(launch.facts?.diagnostics)
        return if (ready.size > 1) StartChoice(suggested(launch)) else ready.singleOrNull()?.let { StartChoice(it) }
    }

    /** Starting by hand ignores the limits of a repository, so many at once are asked about. */
    fun needsConfirmation(count: Int): Boolean = count > 3

    /** The steer's own CLI counts only if it names one (`onquickissue` in the web app). The operator wants this one now. */
    fun steerRequest(item: UpNextItem, body: String, steer: ComposeSteer, baseBranch: String) =
        CreateSessionRequest(
            item.repoPath,
            baseBranch,
            steer.text.trim(),
            agentProvider = steer.agentProviders?.singleOrNull(),
            force = true,
            issueRef = IssueRef(item.issueRef.number, item.issueRef.url, item.issueRef.title, body),
        )

    private enum class Kind { Started, Held, Skipped, Failed }

    /** What the server says about one issue. [repo] is the issue's own, null where the server doesn't name it. */
    private class Entry(val kind: Kind, val number: Long?, val repo: String?, val reason: String? = null, val desig: String? = null)

    fun outcome(items: List<UpNextItem>, result: UpNextStartResult): StartOutcome {
        val entries =
            result.created.map {
                // A task that runs in another repository names its issue apart.
                Entry(Kind.Started, it.issueNumber ?: it.homeIssueNumber, it.homeIssueRepoPath ?: it.repoPath)
            } +
                // Its path is where the task will run, which may be another repository than the issue's.
                result.held.map { Entry(Kind.Held, it.number, null) } +
                result.errors.map {
                    Entry(if (it.code == ALREADY_WORKED) Kind.Skipped else Kind.Failed, it.number, null, it.error.ifBlank { null }, it.desig)
                }
        val matched = match(items, entries)
        val missing = items.filterNot { it in matched }
        // Only an answer that accounts for all it names, and names fewer, left some out.
        val absent = missing.takeIf { entries.size < items.size && matched.size == entries.size }.orEmpty()
        fun of(kind: Kind) = items.filter { matched[it]?.kind == kind }
        val unclear = missing - absent.toSet()
        val failed = items.filter { it in absent || matched[it]?.kind == Kind.Failed }
        return StartOutcome(
            result.created,
            of(Kind.Started) + of(Kind.Held) + of(Kind.Skipped),
            failed,
            unclear,
            feedback(result, of(Kind.Skipped).map { it to matched[it]?.desig }, failed.map { it to matched[it]?.reason }, unclear),
        )
    }

    /**
     * Which entry is about which issue. A number that was sent once says it alone: paths may be written in more
     * than one way. Equal numbers are told apart by the repository, and what is left by elimination.
     */
    private fun match(items: List<UpNextItem>, entries: List<Entry>): Map<UpNextItem, Entry> {
        val matched = mutableMapOf<UpNextItem, Entry>()
        for ((number, same) in items.groupBy { it.number }) {
            val open = same.toMutableList()
            val left = entries.filter { it.number == number }.toMutableList()
            if (same.size > 1)
                for (entry in left.toList()) {
                    val item = open.singleOrNull { it.repoPath == entry.repo } ?: continue
                    matched[item] = entry
                    open -= item
                    left -= entry
                }
            if (left.size == open.size && left.distinctBy { it.kind }.size == 1) matched += open.zip(left)
        }
        return matched
    }

    private fun feedback(
        result: UpNextStartResult,
        skipped: List<Pair<UpNextItem, String?>>,
        failed: List<Pair<UpNextItem, String?>>,
        unclear: List<UpNextItem>,
    ): Feedback {
        val lines = mutableListOf<Words>()
        val created = result.created
        if (created.size == 1) lines += words(R.string.native_ios_upnext_pr_started, created.single().desig)
        else if (created.isNotEmpty()) lines += words(R.string.upnext_started, created.size)
        if (result.held.isNotEmpty()) lines += held(result)
        if (skipped.isNotEmpty())
            lines +=
                words(R.string.upnext_already_working, skipped.joinToString { (item, desig) -> listOfNotNull("#${item.number}", desig).joinToString(" · ") })
        for ((item, reason) in failed) if (reason != null) lines += words(R.string.android_next_not_started, item.number, reason)
        failed.count { it.second == null }.let { if (it > 0) lines += words(R.string.upnext_start_failed, it) }
        if (unclear.isNotEmpty())
            lines +=
                Words.Joined(listOf(Words.Plain(unclear.joinToString { "#${it.number}" }), words(R.string.android_plan_unconfirmed)), ": ")
        val tone =
            when {
                failed.isNotEmpty() -> Feedback.Tone.Failed
                result.held.isNotEmpty() || skipped.isNotEmpty() || unclear.isNotEmpty() -> Feedback.Tone.Warning
                else -> Feedback.Tone.Done
            }
        return Feedback(lines.joined("\n"), tone)
    }

    private fun held(result: UpNextStartResult): Words {
        val count = result.held.size
        return when (result.held.map { it.reason }.distinct().singleOrNull()) {
            HeldReason.queued -> words(R.string.upnext_queued, count)
            HeldReason.memory -> words(R.string.upnext_held_memory, count)
            HeldReason.usage -> words(R.string.upnext_held, count)
            else -> words(R.string.android_newtask_held)
        }
    }

    private const val ALREADY_WORKED = "already_in_progress"
}
