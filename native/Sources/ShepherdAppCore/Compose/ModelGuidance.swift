import ShepherdKit
import SwiftUI

/// Task-context table from ui/src/lib/model-guidance.ts, including non-picker sentinels.
public struct ModelGuidance {
    enum CostTier: String {
        case low, standard, high, premium
        var label: String {
            switch self {
            case .low: L.t("model_cost_low")
            case .standard: L.t("model_cost_standard")
            case .high: L.t("model_cost_high")
            case .premium: L.t("model_cost_premium")
            }
        }
        var mark: String {
            switch self {
            case .low: "$"
            case .standard: "$$"
            case .high: "$$$"
            case .premium: "$$$$"
            }
        }
    }
    enum Tag: String {
        case budget, balanced, strong, max, longContext, providerDefault
        var label: String {
            switch self {
            case .budget: L.t("model_tag_budget")
            case .balanced: L.t("model_tag_balanced")
            case .strong: L.t("model_tag_strong")
            case .max: L.t("model_tag_max")
            case .longContext: L.t("model_tag_long_context")
            case .providerDefault: L.t("model_tag_provider_default")
            }
        }
    }

    let costTier: CostTier
    let tag: Tag
    let detailKey: StaticString
    var costMark: String { costTier.mark }
    public var costBadge: String { costTier.label.uppercased() }
    public var tagBadge: String { tag.label.uppercased() }
    public var detail: String { L.t(detailKey) }

    public static func value(provider: AgentProvider, model: String) -> Self {
        switch model {
        case "auto": return .init(costTier: .standard, tag: .providerDefault, detailKey: "model_guidance_auto")
        case "default": return .init(costTier: .standard, tag: .providerDefault, detailKey: "model_guidance_default")
        case "inherit": return .init(costTier: .standard, tag: .providerDefault, detailKey: "model_guidance_inherit")
        default: break
        }
        if provider == .claude {
            switch model {
            case "claude-mythos-5-2": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_claude_mythos_5_2")
            case "claude-mythos-5-1": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_claude_mythos_5_1")
            case "fable": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_claude_fable")
            case "claude-fable-5-2": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_claude_fable_5_2")
            case "claude-fable-5-1": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_claude_fable_5_1")
            case "opus": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_claude_opus")
            case "opus[1m]": return .init(costTier: .premium, tag: .longContext, detailKey: "model_guidance_claude_opus_1m")
            case "claude-opus-5-6": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_claude_opus_5_6")
            case "claude-opus-5-5": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_claude_opus_5_5")
            case "claude-opus-5-6[1m]": return .init(costTier: .premium, tag: .longContext, detailKey: "model_guidance_claude_opus_5_6_1m")
            case "claude-opus-5-5[1m]": return .init(costTier: .premium, tag: .longContext, detailKey: "model_guidance_claude_opus_5_5_1m")
            case "claude-opus-5": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_claude_opus_5")
            case "claude-opus-5[1m]": return .init(costTier: .premium, tag: .longContext, detailKey: "model_guidance_claude_opus_5_1m")
            case "sonnet": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_claude_sonnet")
            case "sonnet[1m]": return .init(costTier: .high, tag: .longContext, detailKey: "model_guidance_claude_sonnet_1m")
            case "claude-sonnet-5-6": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_claude_sonnet_5_6")
            case "claude-sonnet-5-5": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_claude_sonnet_5_5")
            case "claude-sonnet-5-6[1m]": return .init(costTier: .high, tag: .longContext, detailKey: "model_guidance_claude_sonnet_5_6_1m")
            case "claude-sonnet-5-5[1m]": return .init(costTier: .high, tag: .longContext, detailKey: "model_guidance_claude_sonnet_5_5_1m")
            case "haiku": return .init(costTier: .low, tag: .budget, detailKey: "model_guidance_claude_haiku")
            default: break
            }
        } else {
            switch model {
            case "gpt-6.3-astra": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_codex_63_astra")
            case "gpt-6.2-sol": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_codex_62_sol")
            case "gpt-6.2-astra": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_codex_62_astra")
            case "gpt-6-astra": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_codex_6_astra")
            case "gpt-6.1-terra": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_codex_61_terra")
            case "gpt-6.1-sol": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_codex_61_sol")
            case "gpt-6-sol": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_codex_6_sol")
            case "gpt-6-luna": return .init(costTier: .low, tag: .budget, detailKey: "model_guidance_codex_6_luna")
            case "gpt-5.5": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_codex_55")
            case "gpt-5.6-sol": return .init(costTier: .premium, tag: .max, detailKey: "model_guidance_codex_56_sol")
            case "gpt-5.6-terra": return .init(costTier: .high, tag: .balanced, detailKey: "model_guidance_codex_56_terra")
            case "gpt-5.6-luna": return .init(costTier: .low, tag: .budget, detailKey: "model_guidance_codex_56_luna")
            case "gpt-5.4": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_codex_54")
            case "gpt-5.3-codex": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_codex_53")
            case "gpt-5.1-codex": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_codex_51_codex")
            case "gpt-5-codex": return .init(costTier: .low, tag: .budget, detailKey: "model_guidance_codex_5_codex")
            case "gpt-5.1": return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_codex_51")
            case "gpt-5": return .init(costTier: .low, tag: .budget, detailKey: "model_guidance_codex_5")
            case "o3": return .init(costTier: .high, tag: .strong, detailKey: "model_guidance_codex_o3")
            default: break
            }
        }
        return .init(costTier: .standard, tag: .balanced, detailKey: "model_guidance_unknown")
    }

    static func configuredModelLabel(_ model: String) -> String {
        switch model {
        case "default": L.t("newtask_model_default")
        case "codex-latest-astra": L.t("model_configured_codex_astra_latest")
        case "codex-latest-luna": L.t("model_configured_codex_luna_latest")
        case "codex-latest-sol": L.t("model_configured_codex_sol_latest")
        case "codex-latest-terra": L.t("model_configured_codex_terra_latest")
        case "fable": L.t("model_configured_fable_latest")
        case "opus": L.t("model_configured_opus_latest")
        case "opus[1m]": L.t("model_configured_opus_1m_latest")
        case "claude-mythos-5-2": L.t("model_label_mythos_5_2")
        case "claude-mythos-5-1": L.t("model_label_mythos_5_1")
        case "claude-fable-5-2": L.t("model_label_fable_5_2")
        case "claude-fable-5-1": L.t("model_label_fable_5_1")
        case "claude-opus-5-6": L.t("model_label_opus_5_6")
        case "claude-opus-5-5": L.t("model_label_opus_5_5")
        case "claude-opus-5-6[1m]": L.t("model_label_opus_5_6_1m")
        case "claude-opus-5-5[1m]": L.t("model_label_opus_5_5_1m")
        case "claude-opus-5": L.t("model_label_opus_5")
        case "claude-opus-5[1m]": L.t("model_label_opus_5_1m")
        case "sonnet": L.t("model_configured_sonnet_latest")
        case "sonnet[1m]": L.t("model_configured_sonnet_1m_latest")
        case "claude-sonnet-5-6": L.t("model_label_sonnet_5_6")
        case "claude-sonnet-5-5": L.t("model_label_sonnet_5_5")
        case "claude-sonnet-5-6[1m]": L.t("model_label_sonnet_5_6_1m")
        case "claude-sonnet-5-5[1m]": L.t("model_label_sonnet_5_5_1m")
        default: model
        }
    }

    public static func optionLabel(provider: AgentProvider, model: String) -> String {
        if provider == .codex && ComposeRunConfig.codexFamilyModels.contains(model) { return configuredModelLabel(model) }
        let guidance = value(provider: provider, model: model)
        return "\(configuredModelLabel(model)) · \(guidance.tag.label) · \(guidance.costMark)"
    }
}
