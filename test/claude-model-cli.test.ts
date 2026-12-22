import { describe, expect, it } from "bun:test";
import { CLAUDE_MODEL_MIN_CLI, minCliFor, modelNeedingNewerCli } from "../src/claude-model-cli";

describe("minCliFor", () => {
  it("reports the floor for a model that has one", () => {
    expect(minCliFor("claude-opus-5-5")).toBe("2.1.280");
    expect(minCliFor("claude-opus-5-5[1m]")).toBe("2.1.280");
    expect(minCliFor("claude-sonnet-5-5")).toBe("2.1.284");
    expect(minCliFor("claude-sonnet-5-5[1m]")).toBe("2.1.284");
    expect(minCliFor("claude-fable-5-2")).toBe("2.1.321");
    expect(minCliFor("claude-mythos-5-2")).toBe("2.1.321");
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(minCliFor(model)).toBe("2.1.354");
      expect(minCliFor(`${model}[1m]`)).toBe("2.1.354");
    }
  });

  it("returns null for models with no floor — floating aliases, older pins, junk", () => {
    for (const model of [
      "opus",
      "opus[1m]",
      "claude-opus-5",
      "sonnet",
      "sonnet[1m]",
      "fable",
      "nonsense",
    ])
      expect(minCliFor(model)).toBeNull();
  });

  it("returns null for non-strings", () => {
    expect(minCliFor(null)).toBeNull();
    expect(minCliFor(undefined)).toBeNull();
  });
});

describe("modelNeedingNewerCli", () => {
  it("reports a model the installed CLI is too old for", () => {
    expect(modelNeedingNewerCli(["claude-opus-5-5"], "2.1.277")).toEqual({
      model: "claude-opus-5-5",
      required: "2.1.280",
    });
  });

  it("stays quiet once the CLI reaches the floor, and above it", () => {
    for (const v of ["2.1.280", "2.1.281", "2.2.0", "3.0.0"])
      expect(modelNeedingNewerCli(["claude-opus-5-5"], v)).toBeNull();
  });

  it("fails OPEN on an unreadable version rather than warning about an unknown one", () => {
    expect(modelNeedingNewerCli(["claude-opus-5-5"], null)).toBeNull();
  });

  it("ignores models with no floor, and nulls in the list", () => {
    expect(modelNeedingNewerCli(["opus", "claude-opus-5", null, undefined], "1.0.0")).toBeNull();
  });

  it("skips past models with no floor to reach a stale one", () => {
    expect(
      modelNeedingNewerCli(["opus", null, "claude-opus-5", "claude-opus-5-5"], "2.1.277"),
    ).toEqual({ model: "claude-opus-5-5", required: "2.1.280" });
  });

  it("reports the FIRST stale model — one CLI upgrade fixes them all", () => {
    expect(modelNeedingNewerCli(["claude-opus-5-5[1m]", "claude-opus-5-5"], "2.1.277")?.model).toBe(
      "claude-opus-5-5[1m]",
    );
  });

  it("keys the [1m] variant off the same floor as its base model", () => {
    expect(CLAUDE_MODEL_MIN_CLI["claude-opus-5-5[1m]"]).toBe(
      CLAUDE_MODEL_MIN_CLI["claude-opus-5-5"]!,
    );
    expect(CLAUDE_MODEL_MIN_CLI["claude-sonnet-5-5[1m]"]).toBe(
      CLAUDE_MODEL_MIN_CLI["claude-sonnet-5-5"]!,
    );
  });

  it("flags Sonnet 5.5 on the last CLI without it, not on the first with it", () => {
    expect(modelNeedingNewerCli(["claude-sonnet-5-5"], "2.1.283")).toEqual({
      model: "claude-sonnet-5-5",
      required: "2.1.284",
    });
    expect(modelNeedingNewerCli(["claude-sonnet-5-5"], "2.1.284")).toBeNull();
  });

  it("flags the 5.2 pins on 2.1.319 (2.1.320 was never published), not on 2.1.321", () => {
    for (const model of ["claude-fable-5-2", "claude-mythos-5-2"]) {
      expect(modelNeedingNewerCli([model], "2.1.319")).toEqual({ model, required: "2.1.321" });
      expect(modelNeedingNewerCli([model], "2.1.321")).toBeNull();
    }
  });

  it("flags the 5.6 pins on 2.1.353, not on 2.1.354", () => {
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6[1m]"]) {
      expect(modelNeedingNewerCli([model], "2.1.353")).toEqual({ model, required: "2.1.354" });
      expect(modelNeedingNewerCli([model], "2.1.354")).toBeNull();
    }
  });
});
