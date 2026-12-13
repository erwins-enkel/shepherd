import { describe, it, expect } from "vitest";
import {
  preselectModel,
  preselectEffort,
  reseedRunConfig,
  normalizeRunConfig,
  modelForManualProviderChange,
  modelSettingFor,
  effortSettingFor,
  executionEffortSettingFor,
  type ReseedInput,
  type NormalizeInput,
} from "./run-config";
import type { ProviderTokenConstraint } from "#lib/types.js";

function reseedInput(over: Partial<ReseedInput> = {}): ReseedInput {
  return {
    provider: "claude",
    modelTouched: false,
    effortTouched: false,
    hasInitialModel: false,
    hasInitialEffort: false,
    effectiveModelSetting: "opus",
    effectiveEffortSetting: "default",
    fableAvailable: true,
    ...over,
  };
}

function normalizeInput(over: Partial<NormalizeInput> = {}): NormalizeInput {
  return {
    provider: "claude",
    model: "opus",
    effort: "default",
    fableAvailable: true,
    constraint: null,
    claudeModelSetting: "opus",
    codexModelSetting: "gpt-5.5",
    ...over,
  };
}

const codexOnly: ProviderTokenConstraint = {
  id: "codex:review",
  token: "$review",
  providers: ["codex"],
  label: "review",
};

describe("preselect", () => {
  it("explicit settings win; fable falls back when unavailable", () => {
    expect(preselectModel("opus", "claude", true)).toBe("opus");
    expect(preselectModel("fable", "claude", false)).toBe("default");
    expect(preselectModel("auto", "codex", true)).toBe("default");
  });

  it("a PINNED Fable setting falls back too when Fable is unavailable", () => {
    expect(preselectModel("claude-fable-5-1", "claude", false)).toBe("default");
    expect(preselectModel("claude-fable-5-1", "claude", true)).toBe("claude-fable-5-1");
  });

  it("effort maps default/inherit/absent to the no-flag value", () => {
    expect(preselectEffort("high")).toBe("high");
    expect(preselectEffort("default")).toBe("default");
    expect(preselectEffort("inherit")).toBe("default");
    expect(preselectEffort(undefined)).toBe("default");
  });
});

// The model-transition table from the plan, pinned row by row.
describe("reseedRunConfig (untouched-reseed rule)", () => {
  it("untouched repo switch reseeds model + effort from the setting chain", () => {
    expect(
      reseedRunConfig(
        reseedInput({ effectiveModelSetting: "sonnet", effectiveEffortSetting: "high" }),
      ),
    ).toEqual({ model: "sonnet", effort: "high" });
  });

  it("a touched model survives a repo switch (no reseed field emitted)", () => {
    const out = reseedRunConfig(reseedInput({ modelTouched: true }));
    expect(out.model).toBeUndefined();
    expect(out.effort).toBe("default");
  });

  it("an explicit initialModel pins the picker (CTA seed)", () => {
    const out = reseedRunConfig(reseedInput({ hasInitialModel: true }));
    expect(out.model).toBeUndefined();
  });

  it("fable-unavailable falls back to default in the reseed path", () => {
    expect(
      reseedRunConfig(reseedInput({ effectiveModelSetting: "fable", fableAvailable: false })).model,
    ).toBe("default");
  });
});

describe("normalizeRunConfig (validity correction, touched or not)", () => {
  it("a constraint-excluded provider flips to the constraint's first allowed provider", () => {
    const out = normalizeRunConfig(normalizeInput({ constraint: codexOnly }));
    expect(out.provider).toBe("codex");
    // …and the now-invalid Claude model snaps to the Codex default.
    expect(out.model).toBe("gpt-5.5");
  });

  it("a touched-but-invalid model snaps to the provider default after a provider flip", () => {
    const out = normalizeRunConfig(
      normalizeInput({ provider: "codex", model: "opus", codexModelSetting: "gpt-5.5" }),
    );
    expect(out.model).toBe("gpt-5.5");
  });

  it("a valid model passes through untouched", () => {
    expect(normalizeRunConfig(normalizeInput()).model).toBe("opus");
  });

  it("fable snaps to default when fableAvailable flips false", () => {
    const out = normalizeRunConfig(
      normalizeInput({ model: "fable", fableAvailable: false, claudeModelSetting: "auto" }),
    );
    expect(out.model).toBe("default");
  });

  it("a pinned Fable id snaps to default when fableAvailable flips false", () => {
    const out = normalizeRunConfig(
      normalizeInput({
        model: "claude-fable-5-1",
        fableAvailable: false,
        claudeModelSetting: "auto",
      }),
    );
    expect(out.model).toBe("default");
  });

  it("a retired 5.1 pin stays selected — the pickers stop offering it, but a saved one still runs", () => {
    const out = normalizeRunConfig(
      normalizeInput({
        model: "claude-fable-5-1",
        fableAvailable: true,
        claudeModelSetting: "auto",
      }),
    );
    expect(out.model).toBe("claude-fable-5-1");
  });

  it("an unsupported effort tier snaps to default on Codex (max)", () => {
    const out = normalizeRunConfig(normalizeInput({ provider: "codex", effort: "max" }));
    expect(out.effort).toBe("default");
  });

  it("a supported Codex xhigh effort passes through", () => {
    expect(normalizeRunConfig(normalizeInput({ provider: "codex", effort: "xhigh" })).effort).toBe(
      "xhigh",
    );
  });
});

describe("modelForManualProviderChange (today's unconditional reset, preserved)", () => {
  it("resets to the new provider's default regardless of touched state", () => {
    expect(modelForManualProviderChange("codex", "gpt-5.5", true)).toBe("gpt-5.5");
    expect(modelForManualProviderChange("claude", "opus", true)).toBe("opus");
  });

  it("falls back to 'default' when the setting resolves to an unavailable model", () => {
    expect(modelForManualProviderChange("claude", "fable", false)).toBe("default");
    expect(modelForManualProviderChange("claude", "claude-fable-5-1", false)).toBe("default");
  });
});

describe("Codex model-aware effort correction", () => {
  it.each([
    ["gpt-6-astra", "ultra", "ultra"],
    ["gpt-6.3-astra", "ultra", "ultra"],
    ["gpt-6.2-sol", "ultra", "ultra"],
    ["gpt-6.2-astra", "ultra", "ultra"],
    ["gpt-5.6-sol", "ultra", "ultra"],
    ["gpt-5.6-terra", "ultra", "ultra"],
    ["gpt-5.6-luna", "ultra", "default"],
    ["gpt-5.6-luna", "max", "max"],
    ["gpt-5.5", "max", "default"],
  ])("normalizes %s / %s to %s", (model, effort, expected) => {
    expect(normalizeRunConfig(normalizeInput({ provider: "codex", model, effort })).effort).toBe(
      expected,
    );
  });
  it("uses the corrected model when a provider constraint changes the CLI", () => {
    expect(
      normalizeRunConfig(
        normalizeInput({
          constraint: codexOnly,
          effort: "ultra",
          codexModelSetting: "gpt-6-astra",
        }),
      ),
    ).toEqual({ provider: "codex", model: "gpt-6-astra", effort: "ultra" });
  });
});

describe("modelSettingFor", () => {
  it("prefers a valid repo override, else the provider's global default", () => {
    expect(modelSettingFor("claude", "inherit", "opus", undefined)).toBe("opus");
    expect(modelSettingFor("claude", "sonnet", "opus", undefined)).toBe("sonnet");
    expect(modelSettingFor("claude", "default", "opus", undefined)).toBe("default");
    expect(modelSettingFor("claude", "not-a-model", "opus", undefined)).toBe("opus");
    expect(modelSettingFor("claude", "inherit", undefined, undefined)).toBe("auto");
    expect(modelSettingFor("codex", "inherit", "opus", "gpt-x")).toBe("gpt-x");
  });
});

describe("effortSettingFor", () => {
  const defaults = { effort: "high", claudeEffort: "inherit", codexEffort: "xhigh" };
  it("prefers the repo override, then the engine's own default, then the global default", () => {
    expect(effortSettingFor("codex", "low", defaults)).toBe("low");
    expect(effortSettingFor("codex", "inherit", defaults)).toBe("xhigh");
    expect(effortSettingFor("claude", "inherit", defaults)).toBe("high");
  });
  it("treats the engine's 'default' (no flag) as its own choice", () => {
    expect(effortSettingFor("codex", "inherit", { ...defaults, codexEffort: "default" })).toBe(
      "default",
    );
  });
  it("falls back to 'default' when nothing is configured", () => {
    expect(effortSettingFor("claude", "inherit", {})).toBe("default");
  });
});

describe("executionEffortSettingFor", () => {
  it("prefers the repo override, then the global default, then 'default' (same as planning)", () => {
    expect(executionEffortSettingFor("low", "high")).toBe("low");
    expect(executionEffortSettingFor("default", "high")).toBe("default");
    expect(executionEffortSettingFor("inherit", "high")).toBe("high");
    expect(executionEffortSettingFor("inherit", undefined)).toBe("default");
  });
});

it("keeps the Codex fallback and explicit older choices", () => {
  expect(modelSettingFor("codex", "inherit", undefined, undefined)).toBe("gpt-5.6-sol");
  for (const model of ["gpt-6.1-sol", "gpt-6-astra", "default"]) {
    expect(modelSettingFor("codex", "inherit", "opus", model)).toBe(model);
  }
});
