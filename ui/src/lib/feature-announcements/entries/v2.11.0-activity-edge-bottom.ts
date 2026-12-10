import type { FeatureAnnouncement } from "../../feature-announcements";

// No targetId: every working row carries the fuse, and a coach target keys one node per id.
export default {
  id: "activity-edge-bottom",
  sinceVersion: "2.11.0",
  titleKey: "feat_activity_edge_bottom_title",
  bodyKey: "feat_activity_edge_bottom_body",
} satisfies FeatureAnnouncement;
