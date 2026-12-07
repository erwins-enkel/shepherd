import type { FeatureAnnouncement } from "../../feature-announcements";

// No targetId: every working row carries the fuse (and its scanner light), and a coach target
// keys one node per id.
export default {
  id: "activity-edge",
  sinceVersion: "2.10.0",
  titleKey: "feat_activity_edge_title",
  bodyKey: "feat_activity_edge_body",
} satisfies FeatureAnnouncement;
