import { describe, it, expect } from "vitest";
import { m } from "#lib/paraglide/messages.js";
import { PROMPT_EXPERIMENT_COPY } from "#lib/prompt-experiments.js";
import { promptExperimentExplanation } from "./explanations";

/** The tooltip as the Settings block builds it for one experiment's copy. */
function tooltipFor(id: string) {
  const copy = PROMPT_EXPERIMENT_COPY[id]!;
  return promptExperimentExplanation(id, copy.changes(), {
    arms: copy.arms?.(),
    results: copy.results?.(),
  });
}

describe("promptExperimentExplanation", () => {
  it("names each experiment's own report command and carries its own changes", () => {
    for (const [id, copy] of Object.entries(PROMPT_EXPERIMENT_COPY)) {
      const e = tooltipFor(id);
      const results = e.sections.find((s) => s.label === m.tooltip_prompt_experiment_results());
      expect(results?.text).toContain(`bun run experiment-report ${id} `);
      expect(e.sections[0]!.text).toBe(copy.changes());
    }
    expect(Object.keys(PROMPT_EXPERIMENT_COPY)).toEqual([
      "self-review",
      "boosters",
      "superpowers-off-attended",
    ]);
  });

  it("superpowers-off-attended explains its own enrollment and readout", () => {
    const texts = tooltipFor("superpowers-off-attended").sections.map((s) => s.text);
    expect(texts).toContain(m.settings_prompt_experiment_superpowers_arms());
    expect(texts).toContain(m.settings_prompt_experiment_superpowers_results());
    expect(texts).not.toContain(m.tooltip_prompt_experiment_arms_body());
  });

  it("an experiment without its own text keeps the generic sections", () => {
    const texts = tooltipFor("self-review").sections.map((s) => s.text);
    expect(texts).toContain(m.tooltip_prompt_experiment_arms_body());
    expect(texts).toContain(
      m.tooltip_prompt_experiment_results_body({ experiment: "self-review" }),
    );
  });
});
