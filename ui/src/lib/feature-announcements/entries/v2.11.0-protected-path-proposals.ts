import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // #4599: protected paths proposed from merged-PR history, accepted one by one.
  id: "protected-path-proposals",
  sinceVersion: "2.11.0",
  titleKey: "feat_protected_path_proposals_title",
  bodyKey: "feat_protected_path_proposals_body",
} satisfies FeatureAnnouncement;

export default entry;
