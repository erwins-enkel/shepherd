import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // #4590: mark a Chat steer lasting; a Claude session gets it back after a compaction.
  id: "lasting-steers",
  sinceVersion: "2.11.0",
  titleKey: "feat_lasting_steers_title",
  bodyKey: "feat_lasting_steers_body",
  targetId: "lasting-steers",
} satisfies FeatureAnnouncement;

export default entry;
