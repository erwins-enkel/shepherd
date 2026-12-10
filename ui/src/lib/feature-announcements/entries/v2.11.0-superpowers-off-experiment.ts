import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Settings → Session experiment `superpowers-off-attended` (src/prompt-experiments.ts).
  id: "superpowers-off-experiment",
  sinceVersion: "2.11.0",
  titleKey: "feat_superpowers_off_experiment_title",
  bodyKey: "feat_superpowers_off_experiment_body",
} satisfies FeatureAnnouncement;

export default entry;
