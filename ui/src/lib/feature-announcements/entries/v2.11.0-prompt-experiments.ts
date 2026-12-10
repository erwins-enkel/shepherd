import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Settings → Session prompt A/B experiments (src/prompt-experiments.ts).
  id: "prompt-experiments",
  sinceVersion: "2.11.0",
  titleKey: "feat_prompt_experiments_title",
  bodyKey: "feat_prompt_experiments_body",
} satisfies FeatureAnnouncement;

export default entry;
