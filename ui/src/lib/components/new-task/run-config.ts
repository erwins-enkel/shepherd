import {
  MODELS_BY_PROVIDER,
  isCodexFamilyModel,
  type AgentProvider,
  type ProviderTokenConstraint,
} from "#lib/types.js";
import { promoDefaultModel } from "#lib/fable-promo.js";
import { isFableModel, modelAvailableForProvider } from "#lib/provider-models.js";
import { effortAvailableForProvider } from "#lib/effort-guidance.js";

/** Picker preselect for a model SETTING ("auto" | "default" | <alias>): explicit setting wins,
 *  else the fresh-client promo (Claude) / "default" (Codex); any Fable entry (alias or pinned id)
 *  falls back when unavailable. */
export function preselectModel(
  configured: string | undefined,
  provider: AgentProvider,
  fableAvailable: boolean,
): string {
  const pick =
    configured && configured !== "auto"
      ? configured
      : provider === "claude"
        ? promoDefaultModel()
        : "default";
  return isFableModel(pick) && !fableAvailable ? "default" : pick;
}

/** Effective model SETTING for a provider: the repo override (when valid for that provider) wins,
 *  else the global default for the provider. Shared by NewTask and the backlog task box so the
 *  box shows what the composer will preselect. */
export function modelSettingFor(
  provider: AgentProvider,
  repoOverride: string,
  defaultModel: string | undefined,
  defaultCodexModel: string | undefined,
): string {
  const setting =
    provider === "codex" ? (defaultCodexModel ?? "gpt-5.6-sol") : (defaultModel ?? "auto");
  return repoOverride !== "inherit" &&
    (repoOverride === "auto" ||
      repoOverride === "default" ||
      MODELS_BY_PROVIDER[provider].includes(repoOverride) ||
      (provider === "codex" && isCodexFamilyModel(repoOverride)))
    ? repoOverride
    : setting;
}

/** Effective effort SETTING for a provider: the repo override wins, else that engine's own
 *  default, else the global default — "inherit" at either level falls through. Shared by NewTask
 *  and the backlog task box so the box shows what the composer will preselect. */
export function effortSettingFor(
  provider: AgentProvider,
  repoOverride: string,
  defaults: { effort?: string; claudeEffort?: string; codexEffort?: string },
): string {
  if (repoOverride !== "inherit") return repoOverride;
  const own = provider === "codex" ? defaults.codexEffort : defaults.claudeEffort;
  return own && own !== "inherit" ? own : (defaults.effort ?? "default");
}

/** Effective plan-gated EXECUTION effort SETTING (#3434): the repo override wins, else the global
 *  default. No per-engine split. "default" (= same as planning) is the fall-through. */
export function executionEffortSettingFor(
  repoOverride: string,
  globalDefault: string | undefined,
): string {
  return repoOverride !== "inherit" ? repoOverride : (globalDefault ?? "default");
}

/** Effort SETTING ("default" | "inherit" | <tier>) → picker value. */
export function preselectEffort(setting: string | undefined): string {
  return setting && setting !== "default" && setting !== "inherit" ? setting : "default";
}

export interface ReseedInput {
  provider: AgentProvider;
  modelTouched: boolean;
  effortTouched: boolean;
  /** True when an explicit initialModel/initialEffort prop pins the picker (CTA seeds). */
  hasInitialModel: boolean;
  hasInitialEffort: boolean;
  /** Repo override (unless "inherit") → global default, resolved by the caller. */
  effectiveModelSetting: string;
  effectiveEffortSetting: string;
  fableAvailable: boolean;
}

/** The untouched-reseed rule: while a picker is neither pinned by an explicit initial prop
 *  nor touched by hand, it re-derives from the setting chain on repo/provider change.
 *  Returns only the fields to overwrite. */
export function reseedRunConfig(i: ReseedInput): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  if (!i.hasInitialModel && !i.modelTouched)
    out.model = preselectModel(i.effectiveModelSetting, i.provider, i.fableAvailable);
  if (!i.hasInitialEffort && !i.effortTouched)
    out.effort = preselectEffort(i.effectiveEffortSetting);
  return out;
}

export interface NormalizeInput {
  provider: AgentProvider;
  model: string;
  effort: string;
  fableAvailable: boolean;
  /** Active slash-command provider constraint, if any. */
  constraint: ProviderTokenConstraint | null;
  /** Model SETTING per provider so the corrected provider's default is derivable. */
  claudeModelSetting: string;
  codexModelSetting: string;
}

/** The validity-correction rule, applied always (touched or not): a constraint-excluded
 *  provider flips to the constraint's first allowed provider; an unavailable model snaps to
 *  the provider default (or "default"); an unsupported effort tier snaps to "default". */
export function normalizeRunConfig(i: NormalizeInput): {
  provider: AgentProvider;
  model: string;
  effort: string;
} {
  let provider = i.provider;
  if (i.constraint && !i.constraint.providers.includes(provider)) {
    provider = i.constraint.providers[0] ?? "claude";
  }
  let model = i.model;
  if (!modelAvailableForProvider(provider, model, i.fableAvailable)) {
    const setting = provider === "codex" ? i.codexModelSetting : i.claudeModelSetting;
    const fallback = preselectModel(setting, provider, i.fableAvailable);
    model = modelAvailableForProvider(provider, fallback, i.fableAvailable) ? fallback : "default";
  }
  let effort = i.effort;
  if (!effortAvailableForProvider(provider, effort, model)) effort = "default";
  return { provider, model, effort };
}

/** Manual CLI-select change: today's semantics preserved verbatim — the model resets to the
 *  new provider's default unconditionally (touched or not). */
export function modelForManualProviderChange(
  provider: AgentProvider,
  effectiveModelSetting: string,
  fableAvailable: boolean,
): string {
  const fallback = preselectModel(effectiveModelSetting, provider, fableAvailable);
  return modelAvailableForProvider(provider, fallback, fableAvailable) ? fallback : "default";
}
