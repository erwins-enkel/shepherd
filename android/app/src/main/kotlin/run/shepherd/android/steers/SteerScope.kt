package run.shepherd.android.steers

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer

/** Which saved steers a session offers. Ported from `SteerScope` in `SteerLibrary.swift`. */
object SteerScope {
    fun barSteers(steers: List<ComposeSteer>, repoName: String?, provider: AgentProvider?): List<ComposeSteer> =
        steers.filter { it.inSteerBar && applies(it, repoName, provider) }

    /** An empty list of repos or CLIs means all of them. A repo without a known name matches no list. */
    fun applies(steer: ComposeSteer, repoName: String?, provider: AgentProvider?): Boolean {
        val repos = steer.repos.orEmpty()
        if (repos.isNotEmpty() && repoName !in repos) return false
        val providers = steer.agentProviders.orEmpty()
        return provider == null || providers.isEmpty() || provider in providers
    }
}

/** How a steer is called on a button. */
val ComposeSteer.title: String
    get() = listOfNotNull(emoji?.takeIf { it.isNotEmpty() }, label).joinToString(" ")
