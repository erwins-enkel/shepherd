import { describe, expect, it } from "vitest";
import { modelGuidance, modelGuidanceAlias, modelOptionLabel } from "./model-guidance";
import { configuredModelLabel, modelLabel, runtimeModelLabel } from "./model-label";
import { isFableModel, modelAvailableForProvider } from "./provider-models";

describe("modelGuidance", () => {
  it.each([
    ["gpt-6.3-astra", "premium", "max", "$$$$", "GPT-6.3 Astra"],
    ["gpt-6.2-sol", "high", "strong", "$$$", "GPT-6.2 Sol"],
    ["gpt-6.2-astra", "premium", "max", "$$$$", "GPT-6.2 Astra"],
  ])(
    "offers %s with its own guidance and cost markers",
    (model, costTier, tag, costMark, label) => {
      expect(modelAvailableForProvider("codex", model, false)).toBe(true);
      expect(modelAvailableForProvider("claude", model, true)).toBe(false);
      const guidance = modelGuidance("codex", model);
      expect(guidance).toMatchObject({ costTier, tag, costMark });
      expect(guidance.detail).not.toBe(modelGuidance("codex", "unknown").detail);
      expect(guidance.detail).not.toBe(modelGuidance("codex", "gpt-6.1-sol").detail);
      expect(modelOptionLabel("codex", model)).toBe(`${model} · ${tag} · ${costMark}`);
      expect(runtimeModelLabel(model)).toBe(label);
    },
  );
  it("offers GPT-6.1 Sol with its own guidance and lower cost tier than Astra", () => {
    expect(modelAvailableForProvider("codex", "gpt-6.1-sol", false)).toBe(true);
    const guidance = modelGuidance("codex", "gpt-6.1-sol");
    expect(guidance.costTier).toBe("high");
    expect(guidance.tag).toBe("strong");
    expect(guidance.detail).not.toBe(modelGuidance("codex", "unknown").detail);
    expect(guidance.detail).not.toBe(modelGuidance("codex", "gpt-6-sol").detail);
    expect(modelOptionLabel("codex", "gpt-6.1-sol")).toBe("gpt-6.1-sol · strong · $$$");
    expect(runtimeModelLabel("gpt-6.1-sol")).toBe("GPT-6.1 Sol");
  });
  it("offers GPT-6.1 Terra with its own guidance and lower cost tier than Sol", () => {
    expect(modelAvailableForProvider("codex", "gpt-6.1-terra", false)).toBe(true);
    const guidance = modelGuidance("codex", "gpt-6.1-terra");
    expect(guidance.costTier).toBe("standard");
    expect(guidance.tag).toBe("balanced");
    expect(guidance.detail).not.toBe(modelGuidance("codex", "unknown").detail);
    expect(guidance.detail).not.toBe(modelGuidance("codex", "gpt-6.1-sol").detail);
    expect(runtimeModelLabel("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
  });
  it("identifies Astra as a premium model for complex work", () => {
    const guidance = modelGuidance("codex", "gpt-6-astra");
    expect(guidance.costTier).toBe("premium");
    expect(guidance.tag).toBe("max");
    expect(guidance.detail).not.toBe(modelGuidance("codex", "unknown").detail);
    expect(modelOptionLabel("codex", "gpt-6-astra")).toBe("gpt-6-astra · max · $$$$");
  });
  it("marks Haiku as the cheap classifier fit", () => {
    const guidance = modelGuidance("claude", "haiku", "classifier");

    expect(guidance.costTier).toBe("low");
    expect(guidance.costMark).toBe("$");
    expect(guidance.tag).toBe("budget");
    expect(guidance.contextNote).toContain("Classifier");
  });

  it("marks long-context Claude models as premium or high cost", () => {
    expect(modelGuidance("claude", "opus[1m]").costTier).toBe("premium");
    expect(modelGuidance("claude", "sonnet[1m]").costTier).toBe("high");
  });

  it("gives pinned Opus 5 the same tier and fit as the floating alias it pins", () => {
    expect(modelGuidance("claude", "claude-opus-5").costTier).toBe(
      modelGuidance("claude", "opus").costTier,
    );
    expect(modelGuidance("claude", "claude-opus-5").tag).toBe(modelGuidance("claude", "opus").tag);
    expect(modelGuidance("claude", "claude-opus-5[1m]").costTier).toBe("premium");
    expect(modelGuidance("claude", "claude-opus-5[1m]").tag).toBe(
      modelGuidance("claude", "opus[1m]").tag,
    );
    // Not the unknown-model fallback — each pinned entry carries its own guidance detail.
    expect(modelGuidance("claude", "claude-opus-5").detail).not.toBe(
      modelGuidance("claude", "nope").detail,
    );
    expect(modelGuidance("claude", "claude-opus-5[1m]").detail).not.toBe(
      modelGuidance("claude", "nope").detail,
    );
  });

  it("gives pinned Opus 5.5 the Opus tier and fit, despite listing cheaper than Opus 5", () => {
    // 5.5 lists at $4/$20 against Opus 5's $5/$25, but the tier band drives the unattended-default
    // cost warning and 5.5 is still Opus-priced against sonnet.
    expect(modelGuidance("claude", "claude-opus-5-5").costTier).toBe(
      modelGuidance("claude", "claude-opus-5").costTier,
    );
    expect(modelGuidance("claude", "claude-opus-5-5").tag).toBe(
      modelGuidance("claude", "claude-opus-5").tag,
    );
    expect(modelGuidance("claude", "claude-opus-5-5[1m]").costTier).toBe("premium");
    expect(modelGuidance("claude", "claude-opus-5-5[1m]").tag).toBe(
      modelGuidance("claude", "opus[1m]").tag,
    );
    // Its own guidance copy, not the unknown-model fallback and not Opus 5's.
    for (const alias of ["claude-opus-5-5", "claude-opus-5-5[1m]"]) {
      expect(modelGuidance("claude", alias).detail).not.toBe(
        modelGuidance("claude", "nope").detail,
      );
    }
    expect(modelGuidance("claude", "claude-opus-5-5").detail).not.toBe(
      modelGuidance("claude", "claude-opus-5").detail,
    );
  });

  it("gives pinned Sonnet 5.5 the same tier and fit as the floating Sonnet aliases", () => {
    expect(modelGuidance("claude", "claude-sonnet-5-5").costTier).toBe(
      modelGuidance("claude", "sonnet").costTier,
    );
    expect(modelGuidance("claude", "claude-sonnet-5-5").tag).toBe(
      modelGuidance("claude", "sonnet").tag,
    );
    expect(modelGuidance("claude", "claude-sonnet-5-5[1m]").costTier).toBe(
      modelGuidance("claude", "sonnet[1m]").costTier,
    );
    expect(modelGuidance("claude", "claude-sonnet-5-5[1m]").tag).toBe(
      modelGuidance("claude", "sonnet[1m]").tag,
    );
    // Its own guidance copy (it names the CLI floor), not the unknown-model fallback.
    for (const alias of ["claude-sonnet-5-5", "claude-sonnet-5-5[1m]"]) {
      expect(modelGuidance("claude", alias).detail).not.toBe(
        modelGuidance("claude", "nope").detail,
      );
    }
    expect(modelGuidance("claude", "claude-sonnet-5-5").detail).not.toBe(
      modelGuidance("claude", "sonnet").detail,
    );
  });

  it("gives pinned Fable 5.2 and Mythos 5.2 the premium tier and their own copy", () => {
    for (const alias of ["claude-fable-5-2", "claude-mythos-5-2"]) {
      expect(modelGuidance("claude", alias).costTier).toBe(
        modelGuidance("claude", "fable").costTier,
      );
      expect(modelGuidance("claude", alias).tag).toBe(modelGuidance("claude", "fable").tag);
      expect(modelGuidance("claude", alias).detail).not.toBe(
        modelGuidance("claude", "nope").detail,
      );
    }
  });

  it("gives pinned Fable 5.1 the same tier and fit as the floating alias it pins", () => {
    expect(modelGuidance("claude", "claude-fable-5-1").costTier).toBe(
      modelGuidance("claude", "fable").costTier,
    );
    expect(modelGuidance("claude", "claude-fable-5-1").tag).toBe(
      modelGuidance("claude", "fable").tag,
    );
    expect(modelGuidance("claude", "claude-fable-5-1").detail).not.toBe(
      modelGuidance("claude", "nope").detail,
    );
  });

  it("adds fit and cost markers to option labels", () => {
    expect(modelOptionLabel("codex", "gpt-5.6-sol")).toBe("gpt-5.6-sol · max · $$$$");
    expect(modelOptionLabel("codex", "gpt-5.6-terra")).toBe("gpt-5.6-terra · balanced · $$$");
    expect(modelOptionLabel("codex", "gpt-5.6-luna")).toBe("gpt-5.6-luna · budget · $");
    expect(modelOptionLabel("codex", "gpt-5.3-codex")).toBe("gpt-5.3-codex · balanced · $$");
    expect(modelOptionLabel("claude", "opus[1m]")).toBe(
      "Opus (latest, 1M context) · long context · $$$$",
    );
  });

  it("distinguishes the floating and pinned Fable rows in the picker", () => {
    expect(modelOptionLabel("claude", "fable")).toBe("Fable (latest) · max · $$$$");
    expect(modelOptionLabel("claude", "claude-fable-5-1")).toBe("Fable 5.1 · max · $$$$");
    expect(modelOptionLabel("claude", "claude-fable-5-2")).toBe("Fable 5.2 · max · $$$$");
    expect(modelOptionLabel("claude", "claude-mythos-5-2")).toBe("Mythos 5.2 · max · $$$$");
    expect(modelOptionLabel("claude", "fable")).not.toBe(
      modelOptionLabel("claude", "claude-fable-5-1"),
    );
  });

  it("distinguishes the floating and pinned Opus rows in the picker", () => {
    // The whole point of the pinned entries: side by side they share a fit tag and cost
    // mark, so the LABEL is the only thing telling an operator which one drifts.
    expect(modelOptionLabel("claude", "opus")).toBe("Opus (latest) · strong · $$$");
    expect(modelOptionLabel("claude", "claude-opus-5")).toBe("Opus 5 · strong · $$$");
    expect(modelOptionLabel("claude", "opus")).not.toBe(
      modelOptionLabel("claude", "claude-opus-5"),
    );
    expect(modelOptionLabel("claude", "claude-opus-5[1m]")).toBe(
      "Opus 5 (1M context) · long context · $$$$",
    );
  });

  it("resolves unavailable Fable to Opus 1M for guidance", () => {
    expect(modelGuidanceAlias("fable", false)).toBe("opus[1m]");
    expect(modelGuidanceAlias("fable", true)).toBe("fable");
    expect(modelGuidanceAlias("default", false)).toBe("default");
    // The guard keys off the FAMILY, so the pinned id follows the alias.
    expect(modelGuidanceAlias("claude-fable-5-1", false)).toBe("opus[1m]");
    expect(modelGuidanceAlias("claude-fable-5-1", true)).toBe("claude-fable-5-1");
  });
});

describe("Fable availability guard", () => {
  it("recognises the alias and every pinned Fable id as the Fable family", () => {
    expect(isFableModel("fable")).toBe(true);
    expect(isFableModel("claude-fable-5-1")).toBe(true);
    expect(isFableModel("opus")).toBe(false);
    expect(isFableModel("claude-opus-5")).toBe(false);
    expect(isFableModel(undefined)).toBe(false);
  });

  it("hides both Fable rows when Fable is globally unavailable", () => {
    for (const value of ["fable", "claude-fable-5-1"]) {
      expect(modelAvailableForProvider("claude", value, false)).toBe(false);
      expect(modelAvailableForProvider("claude", value, true)).toBe(true);
    }
    // Non-Fable Claude entries and the provider default are untouched by the flag.
    expect(modelAvailableForProvider("claude", "claude-opus-5", false)).toBe(true);
    expect(modelAvailableForProvider("claude", "default", false)).toBe(true);
  });
});

describe("record vs configured labels", () => {
  // Guard rail for the deliberate split: the floating aliases must NOT say "latest" on
  // record surfaces (session cards, status bar, viewport …), because an archived session
  // ran whichever Opus was current at spawn time — not today's. Collapsing
  // configuredModelLabel into modelLabel as a "consistency fix" trips this.
  it("keeps floating aliases bare on record surfaces and dated on configured ones", () => {
    expect(modelLabel("opus")).toBe("opus");
    expect(configuredModelLabel("opus")).toBe("Opus (latest)");
    expect(modelLabel("fable")).toBe("fable");
    expect(configuredModelLabel("fable")).toBe("Fable (latest)");
    expect(modelLabel("opus[1m]")).toBe("Opus (1M context)");
    expect(configuredModelLabel("opus[1m]")).toBe("Opus (latest, 1M context)");
  });

  it("labels pinned models identically on both surfaces", () => {
    // A pinned name means the same model forever, so there is no tense to disambiguate.
    for (const alias of [
      "claude-opus-5-5",
      "claude-opus-5-5[1m]",
      "claude-opus-5",
      "claude-opus-5[1m]",
      "claude-sonnet-5-5",
      "claude-sonnet-5-5[1m]",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-mythos-5-2",
    ]) {
      expect(configuredModelLabel(alias)).toBe(modelLabel(alias));
    }
    expect(modelLabel("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(modelLabel("claude-sonnet-5-5[1m]")).toBe("Sonnet 5.5 (1M context)");
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-opus-5-5[1m]")).toBe("Opus 5.5 (1M context)");
    expect(modelLabel("claude-opus-5")).toBe("Opus 5");
    expect(modelLabel("claude-opus-5[1m]")).toBe("Opus 5 (1M context)");
    expect(modelLabel("claude-fable-5-1")).toBe("Fable 5.1");
    expect(modelLabel("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelLabel("claude-mythos-5-2")).toBe("Mythos 5.2");
  });

  it("leaves every other alias untouched on both surfaces", () => {
    for (const alias of ["sonnet", "sonnet[1m]", "haiku"]) {
      expect(configuredModelLabel(alias)).toBe(modelLabel(alias));
    }
  });
});

describe("runtime model labels", () => {
  it("formats concrete Codex model slugs", () => {
    expect(runtimeModelLabel("gpt-6-astra")).toBe("GPT-6 Astra");
    expect(runtimeModelLabel("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
  });

  it("formats concrete Claude model slugs", () => {
    expect(runtimeModelLabel("claude-opus-5-1")).toBe("Opus 5.1");
    expect(runtimeModelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(runtimeModelLabel("claude-opus-5-5-20260922")).toBe("Opus 5.5");
    expect(runtimeModelLabel("claude-sonnet-4-8-20260901")).toBe("Sonnet 4.8");
    expect(runtimeModelLabel("claude-sonnet-5-5-20260926")).toBe("Sonnet 5.5");
  });

  it("leaves unknown runtime model ids intact", () => {
    expect(runtimeModelLabel("future-model-alpha")).toBe("future-model-alpha");
  });
});
