import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the Settings row and the prompt line only exist while there is something to offer.
  id: "stats-import",
  sinceVersion: "2.12.0",
  titleKey: "feat_stats_import_title",
  bodyKey: "feat_stats_import_body",
} satisfies FeatureAnnouncement;

export default entry;
