import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The PR number on an Owed card links to the PR. targetId points at the Owed lens chip.
  id: "owed-pr-link",
  sinceVersion: "2.13.0",
  targetId: "owed-lens",
  titleKey: "feat_owed_pr_link_title",
  bodyKey: "feat_owed_pr_link_body",
} satisfies FeatureAnnouncement;

export default entry;
