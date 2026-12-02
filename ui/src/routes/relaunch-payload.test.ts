import { describe, expect, it } from "vitest";
import { relaunchFamilyModel, relaunchOverrides } from "./relaunch-payload";

describe("Relaunch Task payload", () => {
  const base = {
    repoPath: "/repo/other",
    baseBranch: "main",
    prompt: "do the thing",
    model: null,
    effort: null,
    images: [],
    planGateEnabled: null,
  };

  for (const autopilotEnabled of [null, true, false]) {
    it(`forwards autopilotEnabled=${String(autopilotEnabled)}`, () => {
      expect(relaunchOverrides({ ...base, autopilotEnabled })).toMatchObject({
        autopilotEnabled,
      });
    });
  }

  it("forwards a picked sandboxProfile", () => {
    expect(
      relaunchOverrides({ ...base, autopilotEnabled: null, sandboxProfile: "trusted" }),
    ).toMatchObject({ sandboxProfile: "trusted" });
  });

  it("sends an explicit null sandboxProfile for Default (inherit, never re-carry)", () => {
    expect(relaunchOverrides({ ...base, autopilotEnabled: null })).toMatchObject({
      sandboxProfile: null,
    });
  });
});

it("seeds a fresh relaunch from the current family and preserves a later explicit override", () => {
  const model = "gpt-6.2-sol";
  const family = "codex-latest-sol";
  const session = {
    agentProvider: "codex",
    model,
    launchMetadata: {
      agent: { provider: "codex", model },
      resolvedLaunch: { storedModel: model },
      submittedChoices: { model: family },
    },
  } as Parameters<typeof relaunchFamilyModel>[0];
  expect(relaunchFamilyModel(session)).toBe(family);
  expect(relaunchFamilyModel({ ...session, model: "gpt-6.3-sol" })).toBeUndefined();
  expect(relaunchFamilyModel({ ...session, agentProvider: "claude" })).toBeUndefined();
  expect(relaunchFamilyModel({ ...session, launchMetadata: undefined })).toBeUndefined();
  const base = {
    repoPath: "/repo",
    baseBranch: "main",
    prompt: "go",
    effort: null,
    images: [],
    planGateEnabled: null,
    autopilotEnabled: null,
  };
  for (const choice of [family, model, null]) {
    expect(relaunchOverrides({ ...base, model: choice }).model).toBe(choice);
  }
});
