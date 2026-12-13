import Foundation
import ShepherdKit
import SwiftUI

/// Model validity and preselection from new-task/run-config.ts. No view lifecycle dependency.
public enum ComposeRunConfig {
    /// Web AppOverlays marks only Claude held; both coding CLIs must be ready to substitute Codex.
    public static func capacitySuggestedProvider(defaultProvider: AgentProvider,
                                                 diagnostics: DiagnosticsSnapshot?, holdLikely: Bool) -> AgentProvider {
        guard defaultProvider == .claude, holdLikely,
              let diagnostics,
              [AgentProvider.claude, .codex].allSatisfy({ provider in
                  diagnostics.checks.contains { $0.id == provider.rawValue && $0.state.rawValue == "ok" }
              }) else { return defaultProvider }
        return .codex
    }

    /// The CLI a new task preselects (#3449), as the web and the server resolve it: a running epic's
    /// CLI, else the repo's pinned CLI, else the global default.
    public static func preselectProvider(epic: AgentProvider?, repo: AgentProvider?, global: AgentProvider) -> AgentProvider {
        epic ?? repo ?? global
    }

    /// The repo's own CLI from its stored `agentProvider`; "inherit", absent (older server) → nil.
    public static func repoPinnedProvider(_ setting: String?) -> AgentProvider? {
        setting.flatMap(AgentProvider.init(rawValue:))
    }

    public struct Defaults {
        public init(provider: AgentProvider = .claude, claudeModel: String = "auto",
                    codexModel: String = "gpt-5.6-sol", effort: String = "default", fableAvailable: Bool = true,
                    mythosAvailable: Bool = false, executionEffort: String = "default") {
            self.provider = provider; self.claudeModel = claudeModel; self.codexModel = codexModel
            self.effort = effort; self.fableAvailable = fableAvailable; self.mythosAvailable = mythosAvailable
            self.executionEffort = executionEffort
        }
        public var provider: AgentProvider = .claude
        var claudeModel = "auto"
        var codexModel = "gpt-5.6-sol"
        var effort = "default"
        /// Global plan-gated execution effort setting (#3434); "default" = same as planning.
        var executionEffort = "default"
        public var fableAvailable = true
        /// Whether the server's logged-in Claude account can spawn Mythos; absent → hidden.
        public var mythosAvailable = false
        func model(for provider: AgentProvider) -> String { provider == .codex ? codexModel : claudeModel }
    }
    public static func defaults(from settings: ShepherdKit.Settings?) -> Defaults {
        .init(provider: settings?.defaultAgentProvider ?? .claude,
              claudeModel: settings?.defaultModel ?? "auto",
              codexModel: settings?.defaultCodexModel ?? "gpt-5.6-sol",
              effort: settings?.defaultEffort ?? "default",
              fableAvailable: settings?.additionalProperties.value["fableAvailable"] as? Bool ?? true,
              mythosAvailable: settings?.mythosAvailable ?? false,
              // Not in the native Settings schema: read from the open bag; absent (older server) → "default".
              executionEffort: settings?.additionalProperties.value["defaultExecutionEffort"] as? String ?? "default")
    }

    /// Effective execution effort SETTING (#3434), as ui `executionEffortSettingFor`: the repo
    /// override wins, else the global default. No per-CLI split.
    static func executionEffortSetting(repo: String?, global: String) -> String {
        if let repo, repo != "inherit" { return repo }
        return global
    }
    struct Selection {
        var provider: AgentProvider
        var model: String
        var effort: String
    }

    static let claudeModels = ["claude-mythos-5-2", "claude-mythos-5-1", "fable", "claude-fable-5-2", "claude-fable-5-1",
                               "opus", "opus[1m]", "claude-opus-5-5",
                               "claude-opus-5-5[1m]", "claude-opus-5", "claude-opus-5[1m]", "sonnet",
                               "sonnet[1m]", "claude-sonnet-5-5", "claude-sonnet-5-5[1m]", "haiku"]
    /// Pins a newer pin replaced (5.1 → 5.2): still valid values, so a saved one keeps running, but
    /// the pickers only list one as the current value. Mirrors ui RETIRED_PICKER_MODELS.
    static let retiredPickerModels: Set<String> = ["claude-mythos-5-1", "claude-fable-5-1"]
    public static let codexFamilyModels = ["codex-latest-sol", "codex-latest-astra", "codex-latest-terra", "codex-latest-luna"]
    static let codexModels = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-5.6-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4",
                              "gpt-5.3-codex", "gpt-5.1-codex", "gpt-5-codex", "gpt-5.1", "gpt-5", "o3"]
    static let efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]

    public static func providerModels(_ provider: AgentProvider) -> [String] {
        provider == .codex ? codexModels + codexFamilyModels : claudeModels
    }

    public static func providerEfforts(_ provider: AgentProvider, model: String) -> [String] {
        if provider == .claude || model == "gpt-6-luna" || model == "gpt-5.6-luna" { return Array(efforts.prefix(5)) }
        if ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra"].contains(model) { return efforts }
        if codexModels.contains(model) { return Array(efforts.prefix(4)) }
        return efforts
    }

    static func isFable(_ model: String) -> Bool { model == "fable" || model.hasPrefix("claude-fable-") }
    /// Account-gated: offered only when the server's logged-in Claude account has it.
    static func isMythos(_ model: String) -> Bool { model.hasPrefix("claude-mythos-") }

    public static func available(_ model: String, provider: AgentProvider, fableAvailable: Bool,
                                 mythosAvailable: Bool) -> Bool {
        if model == "default" { return true }
        if provider == .claude && isFable(model) && !fableAvailable { return false }
        if isMythos(model) && !mythosAvailable { return false }
        return providerModels(provider).contains(model)
    }

    /// The models a picker lists: every available curated model except a retired pin, which is
    /// kept only as `current` so a saved choice stays selected. Mirrors ui `pickerModels`.
    public static func pickerModels(_ provider: AgentProvider, current: String, fableAvailable: Bool,
                                    mythosAvailable: Bool) -> [String] {
        providerModels(provider).filter {
            ($0 == current || !retiredPickerModels.contains($0))
                && available($0, provider: provider, fableAvailable: fableAvailable, mythosAvailable: mythosAvailable)
        }
    }

    static func preselectModel(_ configured: String?, provider: AgentProvider,
                               fableAvailable: Bool, now: Date = .now) -> String {
        let pick: String
        if let configured, !configured.isEmpty, configured != "auto" { pick = configured }
        else {
            // ui/src/lib/fable-promo.ts: inclusive 2026-06-22 23:59:59 Europe/Berlin.
            pick = provider == .claude && now.timeIntervalSince1970 <= 1_782_165_599 ? "fable" : "default"
        }
        return isFable(pick) && !fableAvailable ? "default" : pick
    }

    static func preselectEffort(_ setting: String?) -> String {
        guard let setting, !setting.isEmpty, setting != "default", setting != "inherit" else { return "default" }
        return setting
    }

    static func modelForManualProviderChange(_ provider: AgentProvider, defaults: Defaults) -> String {
        let fallback = preselectModel(defaults.model(for: provider), provider: provider,
                                      fableAvailable: defaults.fableAvailable)
        return available(fallback, provider: provider, fableAvailable: defaults.fableAvailable,
                         mythosAvailable: defaults.mythosAvailable) ? fallback : "default"
    }

    static func normalizeRunConfig(provider: AgentProvider, model: String, effort: String,
                                   defaults: Defaults, constraint: AgentProvider?) -> Selection {
        let provider = constraint ?? provider
        let model = available(model, provider: provider, fableAvailable: defaults.fableAvailable,
                              mythosAvailable: defaults.mythosAvailable)
            ? model : modelForManualProviderChange(provider, defaults: defaults)
        let effort = effort == "default" || providerEfforts(provider, model: model).contains(effort) ? effort : "default"
        return .init(provider: provider, model: model, effort: effort)
    }
}
