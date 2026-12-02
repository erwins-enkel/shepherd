import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // New Task: Create & Run stays available while the requirements are still being read.
  id: "newtask-early-start",
  sinceVersion: "2.10.0",
  titleKey: "feat_newtask_early_start_title",
  bodyKey: "feat_newtask_early_start_body",
} satisfies FeatureAnnouncement;

export default entry;
