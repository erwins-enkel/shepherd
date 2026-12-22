import { configuredModelLabel } from "#lib/model-label.js";
import { m } from "#lib/paraglide/messages.js";
import { isCodexFamilyModel, type AgentProvider } from "#lib/types.js";

export type ModelGuidanceContext =
  "task" | "default" | "repo" | "role" | "classifier" | "downgrade";
type CostTier = "low" | "standard" | "high" | "premium";
type ModelTag = "budget" | "balanced" | "strong" | "max" | "longContext" | "providerDefault";

export type ModelGuidance = {
  costTier: CostTier;
  costLabel: string;
  costMark: string;
  tag: string;
  detail: string;
  contextNote: string | null;
};

function costLabel(tier: CostTier): string {
  switch (tier) {
    case "low":
      return m.model_cost_low();
    case "standard":
      return m.model_cost_standard();
    case "high":
      return m.model_cost_high();
    case "premium":
      return m.model_cost_premium();
  }
}

function costMark(tier: CostTier): string {
  switch (tier) {
    case "low":
      return "$";
    case "standard":
      return "$$";
    case "high":
      return "$$$";
    case "premium":
      return "$$$$";
  }
}

function tagLabel(tag: ModelTag): string {
  switch (tag) {
    case "budget":
      return m.model_tag_budget();
    case "balanced":
      return m.model_tag_balanced();
    case "strong":
      return m.model_tag_strong();
    case "max":
      return m.model_tag_max();
    case "longContext":
      return m.model_tag_long_context();
    case "providerDefault":
      return m.model_tag_provider_default();
  }
}

function baseGuidance(
  provider: AgentProvider,
  model: string,
): {
  costTier: CostTier;
  tag: ModelTag;
  detail: string;
} {
  if (model === "auto")
    return {
      costTier: "standard",
      tag: "providerDefault",
      detail: m.model_guidance_auto(),
    };
  if (model === "default" || model === "inherit")
    return {
      costTier: "standard",
      tag: "providerDefault",
      detail: model === "inherit" ? m.model_guidance_inherit() : m.model_guidance_default(),
    };

  if (provider === "claude") return claudeGuidance(model);
  return codexGuidance(model);
}

/** Guidance for the floating Claude aliases; a pinned full model name falls through to
 *  {@link pinnedClaudeGuidance}. */
function claudeGuidance(model: string): {
  costTier: CostTier;
  tag: ModelTag;
  detail: string;
} {
  switch (model) {
    case "fable":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_claude_fable() };
    case "opus":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_claude_opus() };
    case "opus[1m]":
      return {
        costTier: "premium",
        tag: "longContext",
        detail: m.model_guidance_claude_opus_1m(),
      };
    case "sonnet":
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_claude_sonnet() };
    case "sonnet[1m]":
      return {
        costTier: "high",
        tag: "longContext",
        detail: m.model_guidance_claude_sonnet_1m(),
      };
    case "haiku":
      return { costTier: "low", tag: "budget", detail: m.model_guidance_claude_haiku() };
    default:
      return pinnedClaudeGuidance(model);
  }
}

/** Guidance for the pinned full Claude model names. */
function pinnedClaudeGuidance(model: string): {
  costTier: CostTier;
  tag: ModelTag;
  detail: string;
} {
  switch (model) {
    // Account-gated (only offered when the logged-in account has it); each Mythos is priced like
    // the Fable of the same version.
    case "claude-mythos-5-2":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_claude_mythos_5_2() };
    case "claude-mythos-5-1":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_claude_mythos_5_1() };
    // Pinned Fable 5.2 mirrors the tier/fit of the floating alias it pins — same model,
    // same price; only the version-drift guarantee differs. Fable 5.1 is a retired pin that a
    // saved value can still show, so it keeps its own row.
    case "claude-fable-5-2":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_claude_fable_5_2() };
    case "claude-fable-5-1":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_claude_fable_5_1() };
    // Opus 5.6 and 5.5 list below Opus 5 ($4/$20 vs $5/$25) but stay in the same tier band — the
    // warning these tiers drive is about the unattended-default cost case, and both are still
    // Opus-priced against sonnet.
    case "claude-opus-5-6":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_claude_opus_5_6() };
    case "claude-opus-5-6[1m]":
      return {
        costTier: "premium",
        tag: "longContext",
        detail: m.model_guidance_claude_opus_5_6_1m(),
      };
    case "claude-opus-5-5":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_claude_opus_5_5() };
    case "claude-opus-5-5[1m]":
      return {
        costTier: "premium",
        tag: "longContext",
        detail: m.model_guidance_claude_opus_5_5_1m(),
      };
    // Pinned Opus 5 mirrors the tier/fit of the floating alias it pins — same model,
    // same price; only the version-drift guarantee differs.
    case "claude-opus-5":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_claude_opus_5() };
    case "claude-opus-5[1m]":
      return {
        costTier: "premium",
        tag: "longContext",
        detail: m.model_guidance_claude_opus_5_1m(),
      };
    // Pinned Sonnet 5.6 and 5.5 keep the tier/fit of the floating alias — same price band; only
    // the version-drift guarantee and the CLI floor differ.
    case "claude-sonnet-5-6":
      return {
        costTier: "standard",
        tag: "balanced",
        detail: m.model_guidance_claude_sonnet_5_6(),
      };
    case "claude-sonnet-5-6[1m]":
      return {
        costTier: "high",
        tag: "longContext",
        detail: m.model_guidance_claude_sonnet_5_6_1m(),
      };
    case "claude-sonnet-5-5":
      return {
        costTier: "standard",
        tag: "balanced",
        detail: m.model_guidance_claude_sonnet_5_5(),
      };
    case "claude-sonnet-5-5[1m]":
      return {
        costTier: "high",
        tag: "longContext",
        detail: m.model_guidance_claude_sonnet_5_5_1m(),
      };
    default:
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_unknown() };
  }
}

function codexGuidance(model: string): {
  costTier: CostTier;
  tag: ModelTag;
  detail: string;
} {
  switch (model) {
    case "gpt-6.3-astra":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_codex_63_astra() };
    case "gpt-6.2-sol":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_codex_62_sol() };
    case "gpt-6.2-astra":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_codex_62_astra() };
    case "gpt-6-astra":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_codex_6_astra() };
    case "gpt-6.1-terra":
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_codex_61_terra() };
    case "gpt-6.1-sol":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_codex_61_sol() };
    case "gpt-6-sol":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_codex_6_sol() };
    case "gpt-6-luna":
      return { costTier: "low", tag: "budget", detail: m.model_guidance_codex_6_luna() };
    case "gpt-5.5":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_codex_55() };
    case "gpt-5.6-sol":
      return { costTier: "premium", tag: "max", detail: m.model_guidance_codex_56_sol() };
    case "gpt-5.6-terra":
      return { costTier: "high", tag: "balanced", detail: m.model_guidance_codex_56_terra() };
    case "gpt-5.6-luna":
      return { costTier: "low", tag: "budget", detail: m.model_guidance_codex_56_luna() };
    case "gpt-5.4":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_codex_54() };
    case "gpt-5.3-codex":
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_codex_53() };
    case "gpt-5.1-codex":
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_codex_51_codex() };
    case "gpt-5-codex":
      return { costTier: "low", tag: "budget", detail: m.model_guidance_codex_5_codex() };
    case "gpt-5.1":
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_codex_51() };
    case "gpt-5":
      return { costTier: "low", tag: "budget", detail: m.model_guidance_codex_5() };
    case "o3":
      return { costTier: "high", tag: "strong", detail: m.model_guidance_codex_o3() };
    default:
      return { costTier: "standard", tag: "balanced", detail: m.model_guidance_unknown() };
  }
}

function contextNote(context: ModelGuidanceContext): string | null {
  switch (context) {
    case "default":
    case "repo":
      return m.model_guidance_default_context_note();
    case "classifier":
      return m.model_guidance_classifier_context_note();
    case "downgrade":
      return m.model_guidance_downgrade_context_note();
    case "task":
    case "role":
      return null;
  }
}

export function modelGuidance(
  provider: AgentProvider,
  model: string,
  context: ModelGuidanceContext = "task",
): ModelGuidance {
  if (provider === "codex" && isCodexFamilyModel(model)) {
    return {
      costTier: "standard",
      costLabel: "",
      costMark: "",
      tag: "",
      detail: m.model_guidance_codex_latest(),
      contextNote: contextNote(context),
    };
  }
  const base = baseGuidance(provider, model);
  return {
    costTier: base.costTier,
    costLabel: costLabel(base.costTier),
    costMark: costMark(base.costTier),
    tag: tagLabel(base.tag),
    detail: base.detail,
    contextNote: contextNote(context),
  };
}

/** Picker option row: label · fit · cost. Uses the CONFIGURED label (an option is a
 *  choice for a run that hasn't happened), so the floating `opus` row reads "Opus
 *  (latest)" and is distinguishable from the pinned "Opus 5" row beside it. */
export function modelOptionLabel(provider: AgentProvider, model: string): string {
  if (provider === "codex" && isCodexFamilyModel(model)) return configuredModelLabel(model);
  const g = modelGuidance(provider, model);
  return `${configuredModelLabel(model)} · ${g.tag} · ${g.costMark}`;
}
