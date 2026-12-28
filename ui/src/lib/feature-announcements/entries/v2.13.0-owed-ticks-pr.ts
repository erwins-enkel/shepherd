import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Manual steps follow the PR body until the merge, and an Owed tick reaches the PR's checkbox.
  // targetId points at the Owed lens chip.
  id: "owed-ticks-pr",
  sinceVersion: "2.13.0",
  targetId: "owed-lens",
  titleKey: "feat_owed_ticks_pr_title",
  bodyKey: "feat_owed_ticks_pr_body",
} satisfies FeatureAnnouncement;

export default entry;
