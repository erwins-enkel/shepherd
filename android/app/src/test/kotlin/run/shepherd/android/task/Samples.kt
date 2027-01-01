package run.shepherd.android.task

import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.ShepherdJson

fun repo(name: String, lastUsed: Long? = null) =
    Repo(name, "/repos/$name", "~/repos/$name", "/repos/$name", isFork = false, hidden = false, lastUsedAt = lastUsed)

fun globalSettings(
    provider: String = "claude",
    claude: String = "opus",
    codex: String = "gpt-6-astra",
    effort: String = "high",
    hold: Boolean = false,
    mythos: Boolean = false,
): Settings =
    ShepherdJson.decodeFromString(
        """{"repoRoot":"/repos","repoRootDisplay":"~/repos","firstRunPending":false,"defaultModel":"$claude",
            "defaultEffort":"$effort","defaultAgentProvider":"$provider","authMode":"subscription",
            "operatorLanguage":"en","defaultCodexModel":"$codex","mythosAvailable":$mythos,
            "usageHoldEnabled":$hold}"""
    )

fun repoConfig(
    provider: String = "inherit",
    model: String = "inherit",
    effort: String = "inherit",
    planGate: Boolean = false,
    autopilot: Boolean = false,
    stewardDefer: Boolean = false,
): RepoConfig =
    ShepherdJson.decodeFromString(
        """{"fieldSources":{},"repoConfigCommit":null,"criticEnabled":true,"criticAllPrs":false,
            "criticSmellLensEnabled":false,"autoAddressEnabled":false,"autopilotEnabled":$autopilot,
            "planGateEnabled":$planGate,"autoDrainEnabled":false,"autoMergeEnabled":false,
            "buildQueueEnabled":false,"draftMode":false,"manualStepsIssueEnabled":false,
            "preWarmEpicLandingCi":false,"epicClaimAutoRelease":false,"mergeWithoutCi":false,
            "epicStacksEnabled":false,"claudeShipStewardDefer":$stewardDefer,"sharedBrowserEnabled":false,
            "claudeAiConnectorsEnabled":false,"hidden":false,"pinned":false,"signoffAuthority":"x",
            "maxAuto":1,"autoLabel":"x","usageCeilingPct":80,"sandboxProfile":"inherit",
            "defaultModel":"$model","defaultEffort":"$effort","agentProvider":"$provider",
            "egressExtraHosts":[],"browserAllowedHosts":[],"repoMode":"forge","previewOpenMode":"x"}"""
    )

fun branchListing(vararg names: String, current: String? = null, default: String? = names.firstOrNull()) =
    BranchListing(names.toList(), current, default)

fun usageLimits(session: Double?, week: Double?): UsageLimits {
    fun window(pct: Double?) = pct?.let { """{"pct":$it,"resetAt":0}""" }
    return ShepherdJson.decodeFromString(
        """{"session5h":${window(session)},"week":${window(week)},"perModelWeek":[],"credits":null,
            "stale":false,"calibratedAt":null,"subscriptionOnly":false}"""
    )
}
