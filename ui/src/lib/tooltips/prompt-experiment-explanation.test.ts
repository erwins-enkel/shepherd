import { describe, it, expect } from "vitest";
import { m } from "#lib/paraglide/messages.js";
import { PROMPT_EXPERIMENT_COPY } from "#lib/prompt-experiments.js";
import { promptExperimentExplanation } from "./explanations";

describe("promptExperimentExplanation", () => {
  it("names each experiment's own report command and carries its own changes", () => {
    for (const [id, copy] of Object.entries(PROMPT_EXPERIMENT_COPY)) {
      const e = promptExperimentExplanation(id, copy.changes());
      const results = e.sections.find((s) => s.label === m.tooltip_prompt_experiment_results());
      expect(results?.text).toContain(`bun run experiment-report ${id} `);
      expect(e.sections[0]!.text).toBe(copy.changes());
    }
    expect(Object.keys(PROMPT_EXPERIMENT_COPY)).toEqual(["self-review", "boosters"]);
  });
});
