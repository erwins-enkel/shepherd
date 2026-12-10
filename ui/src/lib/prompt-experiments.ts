import { m } from "#lib/paraglide/messages.js";

/** UI copy per prompt A/B experiment (server registry: src/prompt-experiments.ts). The Settings
 *  block renders a toggle only for ids listed here, and Settings search indexes exactly these. */
export interface PromptExperimentCopy {
  label: () => string;
  hint: () => string;
  /** The tooltip's "What changes" section. */
  changes: () => string;
  /** Replaces the tooltip's generic "Who gets which prompt" text, for an experiment that enrolls
   *  only some sessions. */
  arms?: () => string;
  /** Replaces the tooltip's generic "Reading the result" text. */
  results?: () => string;
}

export const PROMPT_EXPERIMENT_COPY: Record<string, PromptExperimentCopy> = {
  "self-review": {
    label: () => m.settings_prompt_experiment_self_review_label(),
    hint: () => m.settings_prompt_experiment_self_review_hint(),
    changes: () => m.settings_prompt_experiment_self_review_changes(),
  },
  boosters: {
    label: () => m.settings_prompt_experiment_boosters_label(),
    hint: () => m.settings_prompt_experiment_boosters_hint(),
    changes: () => m.settings_prompt_experiment_boosters_changes(),
  },
  "superpowers-off-attended": {
    label: () => m.settings_prompt_experiment_superpowers_label(),
    hint: () => m.settings_prompt_experiment_superpowers_hint(),
    changes: () => m.settings_prompt_experiment_superpowers_changes(),
    arms: () => m.settings_prompt_experiment_superpowers_arms(),
    results: () => m.settings_prompt_experiment_superpowers_results(),
  },
};

/** One [title, hint] search row per experiment the block can render. */
export function promptExperimentSearchRows(): string[][] {
  return Object.values(PROMPT_EXPERIMENT_COPY).map((c) => [c.label(), c.hint()]);
}
