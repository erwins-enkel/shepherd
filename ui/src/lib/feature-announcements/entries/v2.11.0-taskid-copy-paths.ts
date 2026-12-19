import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the task-id button is per-card, not a single stable anchor.
  id: "taskid-copy-paths",
  sinceVersion: "2.11.0",
  titleKey: "feat_taskid_copy_paths_title",
  bodyKey: "feat_taskid_copy_paths_body",
} satisfies FeatureAnnouncement;

export default entry;
