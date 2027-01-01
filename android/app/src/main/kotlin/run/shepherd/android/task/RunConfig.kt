package run.shepherd.android.task

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.DiagnosticState
import run.shepherd.android.api.models.DiagnosticsSnapshot
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Settings

/** What a new task runs with unless the operator picks something else. */
data class RunDefaults(
    val provider: AgentProvider = AgentProvider.claude,
    val claudeModel: String = "auto",
    val codexModel: String = "gpt-5.6-sol",
    val effort: String = "default",
    /** Whether the server's Claude account can run Mythos. */
    val mythosAvailable: Boolean = false,
    /** From the go-ahead for the plan on; "default" goes on with [effort]. */
    val executionEffort: String = "default",
) {
    fun model(provider: AgentProvider) = if (provider == AgentProvider.codex) codexModel else claudeModel
}

/** The operator's own choices; null follows the defaults. */
data class RunPicks(
    val provider: AgentProvider? = null,
    val model: String? = null,
    val effort: String? = null,
    val executionEffort: String? = null,
)

/** What the task is sent with. Null is unknown, and the server decides. */
data class RunSelection(
    val provider: AgentProvider?,
    val model: String?,
    val effort: String?,
    /** "default" stays with [effort]. */
    val executionEffort: String = "default",
)

/** Which models and efforts exist and which one is preselected (`ComposeRunConfig.swift`, `run-config.ts`). */
object RunConfig {
    // `bun run check:model-mirror` compares these three with src/types.ts, order included.
    val claudeModels =
        listOf(
            "claude-mythos-5-2",
            "claude-mythos-5-1",
            "fable",
            "claude-fable-5-2",
            "claude-fable-5-1",
            "opus",
            "opus[1m]",
            "claude-opus-5-6",
            "claude-opus-5-6[1m]",
            "claude-opus-5-5",
            "claude-opus-5-5[1m]",
            "claude-opus-5",
            "claude-opus-5[1m]",
            "sonnet",
            "sonnet[1m]",
            "claude-sonnet-5-6",
            "claude-sonnet-5-6[1m]",
            "claude-sonnet-5-5",
            "claude-sonnet-5-5[1m]",
            "haiku",
        )
    val codexModels =
        listOf(
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-sol",
            "gpt-6.1-terra",
            "gpt-5.6-sol",
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-6-luna",
            "gpt-5.6-terra",
            "gpt-5.6-luna",
            "gpt-5.5",
            "gpt-5.4",
            "gpt-5.3-codex",
            "gpt-5.1-codex",
            "gpt-5-codex",
            "gpt-5.1",
            "gpt-5",
            "o3",
        )
    val efforts = listOf("low", "medium", "high", "xhigh", "max", "ultra")

    val codexFamilies = listOf("codex-latest-sol", "codex-latest-astra", "codex-latest-terra", "codex-latest-luna")

    /** Still valid, but a newer version replaced them: offered only while one is the current value. */
    private val retired = setOf("claude-mythos-5-1", "claude-fable-5-1")

    private val withUltra =
        setOf(
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-sol",
            "gpt-6.1-terra",
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-5.6-sol",
            "gpt-5.6-terra",
        )

    fun models(provider: AgentProvider): List<String> =
        if (provider == AgentProvider.codex) codexModels + codexFamilies else claudeModels

    fun efforts(provider: AgentProvider, model: String): List<String> =
        when {
            provider == AgentProvider.claude || model == "gpt-6-luna" || model == "gpt-5.6-luna" -> efforts.take(5)
            model in withUltra -> efforts
            model in codexModels -> efforts.take(4)
            else -> efforts
        }

    fun available(model: String, provider: AgentProvider, mythosAvailable: Boolean): Boolean =
        model == "default" ||
            (model in models(provider) && (mythosAvailable || !model.startsWith("claude-mythos-")))

    /** The models to choose from, besides "default". */
    fun pickerModels(provider: AgentProvider, current: String?, mythosAvailable: Boolean): List<String> =
        models(provider).filter { (it == current || it !in retired) && available(it, provider, mythosAvailable) }

    /** The CLI the repo pins; null when it follows the global one or names one this app doesn't know. */
    fun pinnedProvider(setting: String?): AgentProvider? =
        when (setting) {
            "claude" -> AgentProvider.claude
            "codex" -> AgentProvider.codex
            else -> null
        }

    /**
     * The CLI to go on with instead of [global]: Codex while the server would hold a task for Claude back, if both
     * are ready there.
     */
    fun suggestedProvider(global: AgentProvider, diagnostics: DiagnosticsSnapshot?, claudeHeld: Boolean): AgentProvider {
        fun ready(provider: AgentProvider) =
            diagnostics?.checks.orEmpty().any { it.id == provider.value && it.state == DiagnosticState.ok }
        val both = ready(AgentProvider.claude) && ready(AgentProvider.codex)
        return if (global == AgentProvider.claude && claudeHeld && both) AgentProvider.codex else global
    }

    /** The repo's own settings where it has valid ones, else the global ones. */
    fun defaults(settings: Settings, repo: RepoConfig): RunDefaults {
        fun model(provider: AgentProvider, global: String) =
            repo.defaultModel.takeIf { it == "auto" || it == "default" || it in models(provider) } ?: global
        val base = RunDefaults()
        return RunDefaults(
            provider =
                pinnedProvider(repo.agentProvider)
                    ?: settings.defaultAgentProvider.takeIf { it != AgentProvider.unknown_default_open_api }
                    ?: base.provider,
            claudeModel = model(AgentProvider.claude, settings.defaultModel),
            codexModel = model(AgentProvider.codex, settings.defaultCodexModel ?: base.codexModel),
            effort = repo.defaultEffort.takeIf { it != "inherit" } ?: settings.defaultEffort,
            mythosAvailable = settings.mythosAvailable ?: false,
            executionEffort =
                repo.defaultExecutionEffort?.takeIf { it != "inherit" } ?: settings.defaultExecutionEffort ?: base.executionEffort,
        )
    }

    /** [picks] over [defaults]. A model or effort the CLI doesn't have gives way to its default. */
    fun resolve(defaults: RunDefaults?, picks: RunPicks): RunSelection {
        if (defaults == null) return RunSelection(picks.provider, picks.model, picks.effort, picks.executionEffort ?: "default")
        val provider = picks.provider ?: defaults.provider
        fun valid(model: String?) = model?.takeIf { available(it, provider, defaults.mythosAvailable) }
        val model = valid(picks.model) ?: valid(defaults.model(provider)) ?: "default"
        fun tier(effort: String) = effort.takeIf { it in efforts(provider, model) } ?: "default"
        return RunSelection(
            provider,
            model,
            tier(picks.effort ?: defaults.effort),
            tier(picks.executionEffort ?: defaults.executionEffort),
        )
    }
}
